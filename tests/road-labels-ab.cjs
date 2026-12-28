/**
 * A/B fixture diff test for deterministic road-label projection.
 *
 * Default (offline, no Chromium/API keys required):
 *   node tests/road-labels-ab.cjs
 *
 * Optional live CLI A/B check (requires Chromium + provider API keys):
 *   node tests/road-labels-ab.cjs --live
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');

// Provide dummy provider env vars before requiring renderer (matches tests/snapshot-mode.js)
process.env.BASE_LAYER_PROVIDER = process.env.BASE_LAYER_PROVIDER || 'google-3d';
process.env.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || 'test-key';

const { normalizeJob } = require('../lib/jobParser');
const { writeOutput } = require('../lib/outputWriter');
const { compositeRoadLabels, diffPngBuffers } = require('../lib/roadLabelOverlay');
const {
    extractRoadContext,
    resolveRoadLabelText,
    projectRoadLabels
} = require('../public/roadLabels');
const { resolveRoadLabelsEnabled } = require('../src/renderer');

const WIDTH = 2048;
const HEIGHT = 1536;
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'test-job-roads.json');

function createMockSceneContext() {
    const minLon = -116.489;
    const maxLon = -116.485;
    const minLat = 48.3312;
    const maxLat = 48.3333;

    const mockCesium = {
        Cartesian3: {
            fromDegrees: (lon, lat, alt) => ({ lon, lat, alt, x: lon, y: lat, z: alt })
        },
        Cartographic: {
            fromDegrees: (lon, lat) => ({ lon, lat })
        },
        SceneTransforms: {
            worldToWindowCoordinates: (_scene, pos) => {
                const x = 100 + ((pos.lon - minLon) / (maxLon - minLon)) * (WIDTH - 200);
                const y = 100 + ((maxLat - pos.lat) / (maxLat - minLat)) * (HEIGHT - 200);
                return { x, y };
            }
        }
    };

    return {
        scene: {
            canvas: { clientWidth: WIDTH, clientHeight: HEIGHT },
            globe: { getHeight: () => 655 }
        },
        camera: null,
        Cesium: mockCesium
    };
}

function stripTimestamp(metadata) {
    const copy = { ...metadata };
    delete copy.timestamp;
    return copy;
}

async function createSyntheticBasePng() {
    return sharp({
        create: {
            width: WIDTH,
            height: HEIGHT,
            channels: 4,
            background: { r: 64, g: 96, b: 64, alpha: 1 }
        }
    })
        .png()
        .toBuffer();
}

async function runOfflineAbTest() {
    const rawFixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf-8'));
    const job = normalizeJob(rawFixture);

    // 1. normalizeJob preserves roads[] and metadata
    assert.ok(Array.isArray(job.roads), 'normalizeJob must preserve roads[]');
    assert.strictEqual(job.roads.length, 4, 'fixture should contain 4 road entries');
    assert.deepStrictEqual(job.metadata, { geometryOk: true, source: 'osm-way-highway' });

    // 2. resolveRoadLabelsEnabled gating behavior
    assert.strictEqual(resolveRoadLabelsEnabled({}, {}), false, 'default must be off');
    assert.strictEqual(resolveRoadLabelsEnabled({}, { ENABLE_ROAD_LABELS: 'true' }), true);
    assert.strictEqual(resolveRoadLabelsEnabled({}, { ENABLE_ROAD_LABELS: ' TRUE ' }), true);
    assert.strictEqual(resolveRoadLabelsEnabled({}, { ENABLE_ROAD_LABELS: 'false' }), false);
    assert.strictEqual(resolveRoadLabelsEnabled({ roadLabels: true }, { ENABLE_ROAD_LABELS: 'false' }), true);
    assert.strictEqual(resolveRoadLabelsEnabled({ roadLabels: false }, { ENABLE_ROAD_LABELS: 'true' }), false);

    // 3. label-guardrails.md strict per-way resolution (no merging, missing name excluded)
    assert.strictEqual(resolveRoadLabelText(job.roads[0]), 'Prairie Street', 'name must win over ref without merging');
    assert.strictEqual(resolveRoadLabelText(job.roads[1]), 'County Rd 14', 'ref fallback when name absent');
    assert.strictEqual(resolveRoadLabelText(job.roads[2]), 'Old Mill Lane', 'alt_name fallback when name and ref absent');
    assert.strictEqual(resolveRoadLabelText(job.roads[3]), null, 'missing name/ref/alt_name must be excluded');
    assert.strictEqual(resolveRoadLabelText({ tags: { name: 'Elm St', ref: 'US 95' } }), 'Elm St');
    assert.strictEqual(resolveRoadLabelText({ name: 'Ignored Way', geometryOk: false }), null);

    // 4. geometryOk and roads[] gating
    const ctxOk = extractRoadContext(job);
    assert.strictEqual(ctxOk.geometryOk, true);
    const ctxMissingGate = extractRoadContext({ ...job, metadata: { source: 'osm-way-highway' } });
    assert.strictEqual(ctxMissingGate.geometryOk, false, 'geometryOk must default to false when absent');
    const ctxFalseGate = extractRoadContext({ ...job, geometryOk: false });
    assert.strictEqual(ctxFalseGate.geometryOk, false, 'explicit job.geometryOk=false must override metadata.geometryOk=true');

    const sceneContext = createMockSceneContext();
    assert.deepStrictEqual(
        projectRoadLabels(sceneContext, job.roads, { geometryOk: false, width: WIDTH, height: HEIGHT }),
        [],
        'geometryOk=false must yield 0 placements'
    );
    assert.deepStrictEqual(
        projectRoadLabels(sceneContext, [], { geometryOk: true, width: WIDTH, height: HEIGHT }),
        [],
        'empty roads[] must yield 0 placements'
    );

    // 5. Project fixture roads deterministically
    const placements = projectRoadLabels(sceneContext, ctxOk.roads, {
        geometryOk: ctxOk.geometryOk,
        width: WIDTH,
        height: HEIGHT,
        defaultElevation: job.elevation,
        centroid: job.centroid
    });
    assert.strictEqual(placements.length, 3, 'expected 3 labeled roads (unnamed way excluded)');
    assert.deepStrictEqual(
        placements.map(p => p.text).sort(),
        ['County Rd 14', 'Old Mill Lane', 'Prairie Street']
    );

    // Verify determinism across repeated calls
    const placementsRepeat = projectRoadLabels(sceneContext, ctxOk.roads, {
        geometryOk: ctxOk.geometryOk,
        width: WIDTH,
        height: HEIGHT,
        defaultElevation: job.elevation,
        centroid: job.centroid
    });
    assert.deepStrictEqual(placements, placementsRepeat, 'projection must be deterministic');

    // 5b. Proximity-priority check: closer shorter side road beats farther longer segment with same name
    const dupRoads = [
        {
            id: 'way/far_long',
            name: 'County Road 276',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [-116.4889, 48.33315],
                    [-116.4851, 48.33315]
                ]
            }
        },
        {
            id: 'way/close_side',
            name: 'County Road 276',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [-116.4876, 48.33245],
                    [-116.4864, 48.33245]
                ]
            }
        }
    ];
    const proxPlacements = projectRoadLabels(sceneContext, dupRoads, {
        geometryOk: true,
        width: WIDTH,
        height: HEIGHT,
        centroid: job.centroid
    });
    assert.strictEqual(proxPlacements.length, 1, 'duplicate road name should dedupe to 1 label');
    assert.strictEqual(proxPlacements[0].id, 'way/close_side', 'closer side road must win over farther longer road');

    // 5c. Geo-anchor check: under perspective foreshortening where the far geo end sits
    // closer to screen center than the near geo end, label must still anchor near the geo-closest end.
    const perspectiveScene = {
        scene: { canvas: { clientWidth: WIDTH, clientHeight: HEIGHT }, globe: { getHeight: () => 269 } },
        camera: null,
        Cesium: {
            Cartesian3: { fromDegrees: (lon, lat, alt) => ({ lon, lat, alt, x: lon, y: lat, z: alt }) },
            Cartographic: { fromDegrees: (lon, lat) => ({ lon, lat }) },
            SceneTransforms: {
                worldToWindowCoordinates: (_scene, pos) => {
                    // Centroid (-93.2925, 37.8654) projects to (1024, 900).
                    // Near road end (-93.2935, 37.8654) projects far right (1800, 900).
                    // Far road end (-93.2935, 37.8580) foreshortens near screen center (1050, 780).
                    if (Math.abs(pos.lat - 37.8580) < 0.001) return { x: 1050, y: 780 };
                    if (Math.abs(pos.lon - (-93.2935)) < 0.0002) return { x: 1800, y: 900 };
                    return { x: 1024, y: 900 };
                }
            }
        }
    };
    const geoAnchorPlacements = projectRoadLabels(perspectiveScene, [{
        id: 'way/perspective_road',
        name: 'County Road 276',
        geometry: {
            type: 'LineString',
            coordinates: [
                [-93.2935, 37.8654],
                [-93.2935, 37.8580]
            ]
        }
    }], {
        geometryOk: true,
        width: WIDTH,
        height: HEIGHT,
        centroid: { lon: -93.2925, lat: 37.8654 }
    });
    assert.strictEqual(geoAnchorPlacements.length, 1);
    assert.ok(
        geoAnchorPlacements[0].x > 1400,
        `expected label anchored near geo-closest end (x > 1400), got x=${geoAnchorPlacements[0].x}`
    );

    // 5d. n8n Canonical Roads shape compatibility (displayName + polylines with { lat, lng })
    const canonicalPlacements = projectRoadLabels(sceneContext, [{
        displayName: 'Apple Ln',
        aliases: [],
        priority: 1,
        highway: 'residential',
        distanceMeters: 65,
        polylines: [[
            { lat: 48.33245, lng: -116.4876 },
            { lat: 48.33245, lng: -116.4864 }
        ]]
    }], {
        geometryOk: true,
        width: WIDTH,
        height: HEIGHT,
        centroid: job.centroid
    });
    assert.strictEqual(canonicalPlacements.length, 1, 'Canonical Roads shape must produce 1 placement');
    assert.strictEqual(canonicalPlacements[0].text, 'Apple Ln', 'displayName must be used when name is absent');

    // 6. A/B composite and outputWriter verification
    const basePng = await createSyntheticBasePng();
    const flagOffPng = await compositeRoadLabels(basePng, [], { width: WIDTH, height: HEIGHT });
    assert.ok(basePng.equals(flagOffPng), 'flag-off PNG must be byte-for-byte identical to base PNG');

    const geometryFalsePng = await compositeRoadLabels(
        basePng,
        projectRoadLabels(sceneContext, job.roads, { geometryOk: false, width: WIDTH, height: HEIGHT }),
        { width: WIDTH, height: HEIGHT }
    );
    assert.ok(basePng.equals(geometryFalsePng), 'geometryOk=false PNG must be byte-for-byte identical to base PNG');

    const roadLabelsPng = await compositeRoadLabels(basePng, placements, { width: WIDTH, height: HEIGHT });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rpp-road-labels-ab-'));
    try {
        const dirA = path.join(tmpRoot, 'off');
        const dirB = path.join(tmpRoot, 'on');
        const pathA = path.join(dirA, 'property_overhead.png');
        const pathB = path.join(dirB, 'property_overhead.png');

        const baseMeta = {
            order_id: job.order_id,
            customer_id: job.customer_id,
            width: WIDTH,
            height: HEIGHT,
            centroid: job.centroid,
            elevation: job.elevation,
            acreage: job.acreage,
            has_reference: false,
            shot: 'overhead',
            heading: 0,
            pitch: -89.9
        };

        await writeOutput(flagOffPng, { ...baseMeta, timestamp: '2026-01-01T00:00:00.000Z' }, pathA);
        await writeOutput(roadLabelsPng, { ...baseMeta, timestamp: '2026-01-01T00:00:01.000Z' }, pathB);

        // Exact file naming check (no stray mask artifacts)
        assert.deepStrictEqual(fs.readdirSync(dirA).sort(), ['property_overhead.json', 'property_overhead.png']);
        assert.deepStrictEqual(fs.readdirSync(dirB).sort(), ['property_overhead.json', 'property_overhead.png']);

        // JSON metadata parity check
        const metaA = JSON.parse(fs.readFileSync(path.join(dirA, 'property_overhead.json'), 'utf-8'));
        const metaB = JSON.parse(fs.readFileSync(path.join(dirB, 'property_overhead.json'), 'utf-8'));
        assert.deepStrictEqual(stripTimestamp(metaA), stripTimestamp(metaB), 'JSON metadata must match');

        // Pixel diff confinement check
        const diff = await diffPngBuffers(
            fs.readFileSync(pathA),
            fs.readFileSync(pathB),
            placements.map(p => p.bbox)
        );
        assert.ok(diff.changedPixels > 0, 'road labels must visibly alter pixels');
        assert.strictEqual(
            diff.outsideChangedPixels,
            0,
            `expected 0 changed pixels outside label bboxes, got ${diff.outsideChangedPixels}`
        );

        console.log(
            `✅ Offline road-labels A/B test passed (${placements.length} labels, ${diff.changedPixels} changed px, ${diff.outsideChangedPixels} outside bbox).`
        );
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

async function runLiveCliAbTest() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rpp-road-labels-live-'));
    try {
        const dirA = path.join(tmpRoot, 'off');
        const dirB = path.join(tmpRoot, 'on');
        fs.mkdirSync(dirA, { recursive: true });
        fs.mkdirSync(dirB, { recursive: true });

        const renderBin = path.join(__dirname, '..', 'bin', 'render.js');
        const env = { ...process.env, SNAPSHOT_MODE: 'overhead_only' };
        delete env.ENABLE_ROAD_LABELS;

        execFileSync(process.execPath, [renderBin, FIXTURE_PATH, '--output', path.join(dirA, 'property.png')], {
            env,
            stdio: 'inherit'
        });
        execFileSync(
            process.execPath,
            [renderBin, FIXTURE_PATH, '--output', path.join(dirB, 'property.png'), '--road-labels'],
            { env, stdio: 'inherit' }
        );

        assert.deepStrictEqual(fs.readdirSync(dirA).sort(), ['property_overhead.json', 'property_overhead.png']);
        assert.deepStrictEqual(fs.readdirSync(dirB).sort(), ['property_overhead.json', 'property_overhead.png']);

        const metaA = JSON.parse(fs.readFileSync(path.join(dirA, 'property_overhead.json'), 'utf-8'));
        const metaB = JSON.parse(fs.readFileSync(path.join(dirB, 'property_overhead.json'), 'utf-8'));
        assert.deepStrictEqual(stripTimestamp(metaA), stripTimestamp(metaB), 'live JSON metadata must match');

        const diff = await diffPngBuffers(
            fs.readFileSync(path.join(dirA, 'property_overhead.png')),
            fs.readFileSync(path.join(dirB, 'property_overhead.png'))
        );
        console.log(`✅ Live CLI road-labels A/B check finished (${diff.changedPixels} changed px across overhead shot).`);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

const isLive = process.argv.includes('--live');
(isLive ? runLiveCliAbTest() : runOfflineAbTest()).catch(err => {
    console.error('❌ Road-labels A/B test failed:', err);
    process.exit(1);
});
