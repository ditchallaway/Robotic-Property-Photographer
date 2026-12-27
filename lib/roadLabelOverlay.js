/**
 * Separate overlay SVG builder and sharp compositor for deterministic road labels.
 * Keeps the base Cesium map render pass untouched (per .agents/rules/overlay-rules.md).
 */
const sharp = require('sharp');

function escapeXml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function buildRoadLabelOverlaySvg(placements, options = {}) {
    const width = options.width || 2048;
    const height = options.height || 1536;
    const safePlacements = Array.isArray(placements) ? placements : [];

    const defs = [];
    const groups = [];

    for (let i = 0; i < safePlacements.length; i++) {
        const p = safePlacements[i];
        const halfW = p.boxWidth / 2;
        const halfH = p.boxHeight / 2;
        const clipId = `road-label-clip-${i}`;

        defs.push(
            `<clipPath id="${clipId}"><rect x="${-halfW}" y="${-halfH}" width="${p.boxWidth}" height="${p.boxHeight}" rx="8" ry="8"/></clipPath>`
        );

        groups.push(
            `<g transform="translate(${p.x}, ${p.y}) rotate(${p.angleDeg})">` +
                `<rect x="${-halfW}" y="${-halfH}" width="${p.boxWidth}" height="${p.boxHeight}" rx="8" ry="8" fill="rgba(15, 23, 42, 0.80)" stroke="rgba(255, 255, 255, 0.92)" stroke-width="2"/>` +
                `<text x="0" y="0" clip-path="url(#${clipId})" text-anchor="middle" dominant-baseline="central" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="${p.fontSize}" font-weight="700" fill="#FFFFFF">${escapeXml(p.text)}</text>` +
            `</g>`
        );
    }

    return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
            `<defs>${defs.join('')}</defs>` +
            `${groups.join('')}` +
        `</svg>`
    );
}

/**
 * Composite road label overlay SVG onto a base PNG buffer.
 * Returns basePngBuffer untouched (no re-encoding) when placements is empty.
 */
async function compositeRoadLabels(basePngBuffer, placements, options = {}) {
    if (!Array.isArray(placements) || placements.length === 0) {
        return basePngBuffer;
    }

    const width = options.width || 2048;
    const height = options.height || 1536;
    const svg = buildRoadLabelOverlaySvg(placements, { width, height });

    return sharp(basePngBuffer)
        .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
        .png()
        .toBuffer();
}

function isPixelInAnyBbox(x, y, bboxes) {
    for (let i = 0; i < bboxes.length; i++) {
        const b = bboxes[i];
        if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) {
            return true;
        }
    }
    return false;
}

/**
 * Compare two PNG buffers pixel-by-pixel and report whether changed pixels
 * are confined to the provided label bounding boxes.
 */
async function diffPngBuffers(pngBufferA, pngBufferB, allowedBboxes = []) {
    const imgA = await sharp(pngBufferA).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const imgB = await sharp(pngBufferB).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    if (imgA.info.width !== imgB.info.width || imgA.info.height !== imgB.info.height) {
        throw new Error(
            `PNG dimension mismatch: ${imgA.info.width}x${imgA.info.height} vs ${imgB.info.width}x${imgB.info.height}`
        );
    }

    const { width, height } = imgA.info;
    const totalPixels = width * height;
    const bufA = imgA.data;
    const bufB = imgB.data;

    let changedPixels = 0;
    let insideChangedPixels = 0;
    let outsideChangedPixels = 0;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            if (
                bufA[idx] !== bufB[idx] ||
                bufA[idx + 1] !== bufB[idx + 1] ||
                bufA[idx + 2] !== bufB[idx + 2] ||
                bufA[idx + 3] !== bufB[idx + 3]
            ) {
                changedPixels++;
                if (isPixelInAnyBbox(x, y, allowedBboxes)) {
                    insideChangedPixels++;
                } else {
                    outsideChangedPixels++;
                }
            }
        }
    }

    return {
        width,
        height,
        totalPixels,
        changedPixels,
        insideChangedPixels,
        outsideChangedPixels
    };
}

module.exports = {
    escapeXml,
    buildRoadLabelOverlaySvg,
    compositeRoadLabels,
    diffPngBuffers
};
