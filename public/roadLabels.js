(function(root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.RoadLabels = factory();
    }
}(typeof self !== 'undefined' ? self : this, function() {
    'use strict';

    var METADATA_KEYS = ['metadata', 'roadMetadata', 'roadsMetadata', 'road_metadata', 'roads_metadata'];
    var PLACEMENT_FRACTIONS = [0.5, 0.35, 0.65, 0.25, 0.75];
    var MIN_VISIBLE_LENGTH_PX = 40;
    var NEAR_PLANE_DIST = 1.0;
    var VIEWPORT_EDGE_PAD = 8;
    var BBOX_PAD = 6;

    function isPlainObject(value) {
        return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    function normalizeText(value) {
        if (typeof value !== 'string') {
            return null;
        }
        var cleaned = value.replace(/\s+/g, ' ').trim();
        return cleaned.length > 0 ? cleaned : null;
    }

    function round2(value) {
        return Math.round(value * 100) / 100;
    }

    /**
     * Extract roads[], normalized metadata, and strict boolean geometryOk from a job payload.
     * Defaults geometryOk to false unless explicitly true.
     */
    function extractRoadContext(job) {
        var safeJob = isPlainObject(job) ? job : {};
        var roads = Array.isArray(safeJob.roads) ? safeJob.roads : [];
        var metadata = {};

        for (var i = 0; i < METADATA_KEYS.length; i++) {
            var key = METADATA_KEYS[i];
            if (isPlainObject(safeJob[key])) {
                Object.assign(metadata, safeJob[key]);
            }
        }

        var geometryOkCandidates = [
            safeJob.geometryOk,
            safeJob.geometry_ok
        ];
        for (var j = 0; j < METADATA_KEYS.length; j++) {
            var metaSource = safeJob[METADATA_KEYS[j]];
            if (isPlainObject(metaSource)) {
                geometryOkCandidates.push(metaSource.geometryOk, metaSource.geometry_ok);
            }
        }

        var geometryOk = false;
        for (var k = 0; k < geometryOkCandidates.length; k++) {
            if (typeof geometryOkCandidates[k] === 'boolean') {
                geometryOk = geometryOkCandidates[k] === true;
                break;
            }
        }

        return {
            roads: roads,
            metadata: Object.assign({}, metadata, { geometryOk: geometryOk }),
            geometryOk: geometryOk
        };
    }

    /**
     * Strict single-entry label resolution per .agents/rules/label-guardrails.md:
     * name -> ref -> alt_name (top-level, then road.tags), falling back to road.label.
     * Never merges names across multiple ways. Missing/empty name returns null.
     */
    function resolveRoadLabelText(road) {
        if (!isPlainObject(road) || road.geometryOk === false) {
            return null;
        }

        var tags = isPlainObject(road.tags) ? road.tags : {};
        var candidates = [
            road.name,
            road.ref,
            road.alt_name,
            tags.name,
            tags.ref,
            tags.alt_name,
            road.label
        ];

        for (var i = 0; i < candidates.length; i++) {
            var text = normalizeText(candidates[i]);
            if (text !== null) {
                return text;
            }
        }

        return null;
    }

    function normalizeCoordPoint(point) {
        var lon;
        var lat;
        var alt;

        if (Array.isArray(point) && point.length >= 2) {
            lon = point[0];
            lat = point[1];
            if (point.length >= 3 && Number.isFinite(point[2])) {
                alt = point[2];
            }
        } else if (isPlainObject(point)) {
            lon = point.lon !== undefined ? point.lon : point.lng;
            lat = point.lat;
            if (Number.isFinite(point.alt)) {
                alt = point.alt;
            } else if (Number.isFinite(point.elevation)) {
                alt = point.elevation;
            }
        } else {
            return null;
        }

        if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
            return null;
        }
        if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
            return null;
        }

        return alt !== undefined ? [lon, lat, alt] : [lon, lat];
    }

    function normalizeLine(points) {
        if (!Array.isArray(points) || points.length < 2) {
            return null;
        }

        var normalized = [];
        for (var i = 0; i < points.length; i++) {
            var pt = normalizeCoordPoint(points[i]);
            if (pt !== null) {
                normalized.push(pt);
            }
        }

        return normalized.length >= 2 ? normalized : null;
    }

    /**
     * Extract validated polylines (arrays of [lon, lat] or [lon, lat, alt]) from a road entry.
     * Supports GeoJSON LineString, MultiLineString, flat coordinate arrays, or { lat, lon } points.
     */
    function extractRoadPolylines(road) {
        if (!isPlainObject(road)) {
            return [];
        }

        var polylines = [];
        var geometry = road.geometry;

        if (isPlainObject(geometry) && typeof geometry.type === 'string' && Array.isArray(geometry.coordinates)) {
            if (geometry.type === 'LineString') {
                var ls = normalizeLine(geometry.coordinates);
                if (ls) polylines.push(ls);
            } else if (geometry.type === 'MultiLineString') {
                for (var i = 0; i < geometry.coordinates.length; i++) {
                    var mls = normalizeLine(geometry.coordinates[i]);
                    if (mls) polylines.push(mls);
                }
            }
            return polylines;
        }

        var sources = [geometry, road.coordinates, road.polyline, road.points];
        for (var s = 0; s < sources.length; s++) {
            var src = sources[s];
            if (!Array.isArray(src) || src.length === 0) {
                continue;
            }

            // Detect MultiLineString-like nested array: [[[lon, lat], ...], ...]
            if (Array.isArray(src[0]) && src[0].length > 0 && (Array.isArray(src[0][0]) || isPlainObject(src[0][0]))) {
                for (var m = 0; m < src.length; m++) {
                    var nested = normalizeLine(src[m]);
                    if (nested) polylines.push(nested);
                }
            } else {
                var flat = normalizeLine(src);
                if (flat) polylines.push(flat);
            }

            if (polylines.length > 0) {
                return polylines;
            }
        }

        return polylines;
    }

    /**
     * Deterministic Liang-Barsky segment clipping against axis-aligned rectangle.
     */
    function clipSegmentToRect(x0, y0, x1, y1, rect) {
        var minX = rect.minX;
        var minY = rect.minY;
        var maxX = rect.maxX;
        var maxY = rect.maxY;

        var dx = x1 - x0;
        var dy = y1 - y0;
        var p = [-dx, dx, -dy, dy];
        var q = [x0 - minX, maxX - x0, y0 - minY, maxY - y0];

        var t0 = 0;
        var t1 = 1;

        for (var i = 0; i < 4; i++) {
            if (p[i] === 0) {
                if (q[i] < 0) {
                    return null;
                }
            } else {
                var r = q[i] / p[i];
                if (p[i] < 0) {
                    if (r > t1) return null;
                    if (r > t0) t0 = r;
                } else {
                    if (r < t0) return null;
                    if (r < t1) t1 = r;
                }
            }
        }

        return {
            x0: x0 + t0 * dx,
            y0: y0 + t0 * dy,
            x1: x0 + t1 * dx,
            y1: y0 + t1 * dy
        };
    }

    /**
     * Compute padded axis-aligned bounding box for a rotated label rectangle.
     */
    function computeLabelBbox(x, y, boxWidth, boxHeight, angleDeg, pad) {
        var effectivePad = pad === undefined ? BBOX_PAD : pad;
        var rad = (angleDeg * Math.PI) / 180;
        var cos = Math.abs(Math.cos(rad));
        var sin = Math.abs(Math.sin(rad));
        var hw = boxWidth / 2;
        var hh = boxHeight / 2;
        var extentX = hw * cos + hh * sin + effectivePad;
        var extentY = hw * sin + hh * cos + effectivePad;

        return {
            left: Math.floor(x - extentX),
            top: Math.floor(y - extentY),
            right: Math.ceil(x + extentX),
            bottom: Math.ceil(y + extentY)
        };
    }

    function bboxesOverlap(a, b) {
        return !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
    }

    function bboxInsideRect(bbox, width, height, edgePad) {
        return bbox.left >= edgePad
            && bbox.top >= edgePad
            && bbox.right <= width - edgePad
            && bbox.bottom <= height - edgePad;
    }

    function clipWorldSegmentToNearPlane(p0, p1, camera) {
        if (!camera || !camera.positionWC || !camera.directionWC) {
            return [p0, p1];
        }

        var camPos = camera.positionWC;
        var camDir = camera.directionWC;

        var d0 = (p0.x - camPos.x) * camDir.x + (p0.y - camPos.y) * camDir.y + (p0.z - camPos.z) * camDir.z;
        var d1 = (p1.x - camPos.x) * camDir.x + (p1.y - camPos.y) * camDir.y + (p1.z - camPos.z) * camDir.z;

        var in0 = d0 > NEAR_PLANE_DIST;
        var in1 = d1 > NEAR_PLANE_DIST;

        if (!in0 && !in1) {
            return null;
        }
        if (in0 && in1) {
            return [p0, p1];
        }

        var denom = d1 - d0;
        if (denom === 0) {
            return null;
        }
        var t = (NEAR_PLANE_DIST - d0) / denom;
        var clipped = {
            x: p0.x + t * (p1.x - p0.x),
            y: p0.y + t * (p1.y - p0.y),
            z: p0.z + t * (p1.z - p0.z)
        };

        return in0 ? [p0, clipped] : [clipped, p1];
    }

    function getWorldToWindowFn(sceneContext, Cesium) {
        if (sceneContext && typeof sceneContext.worldToWindowCoordinates === 'function') {
            return sceneContext.worldToWindowCoordinates;
        }
        if (Cesium && Cesium.SceneTransforms && typeof Cesium.SceneTransforms.worldToWindowCoordinates === 'function') {
            return Cesium.SceneTransforms.worldToWindowCoordinates.bind(Cesium.SceneTransforms);
        }
        return null;
    }

    function toCartesian(point, scene, Cesium, defaultElevation) {
        var lon = point[0];
        var lat = point[1];
        var elev;

        if (point.length >= 3 && Number.isFinite(point[2])) {
            elev = point[2];
        } else if (scene && scene.globe && typeof scene.globe.getHeight === 'function' && Cesium && Cesium.Cartographic && typeof Cesium.Cartographic.fromDegrees === 'function') {
            var sampled = scene.globe.getHeight(Cesium.Cartographic.fromDegrees(lon, lat));
            elev = Number.isFinite(sampled) ? sampled : defaultElevation;
        } else {
            elev = defaultElevation;
        }

        if (Cesium && Cesium.Cartesian3 && typeof Cesium.Cartesian3.fromDegrees === 'function') {
            return Cesium.Cartesian3.fromDegrees(lon, lat, elev);
        }

        return { lon: lon, lat: lat, alt: elev, x: lon, y: lat, z: elev };
    }

    function projectPoint(worldPos, scene, worldToWindow, scaleX, scaleY) {
        var win = worldToWindow(scene, worldPos);
        if (!win || !Number.isFinite(win.x) || !Number.isFinite(win.y)) {
            return null;
        }
        return {
            x: win.x * scaleX,
            y: win.y * scaleY
        };
    }

    function buildChainsFromSegments(segments) {
        var chains = [];
        var current = null;
        var EPS = 1e-3;

        for (var i = 0; i < segments.length; i++) {
            var seg = segments[i];
            if (!current) {
                current = [{ x: seg.x0, y: seg.y0 }, { x: seg.x1, y: seg.y1 }];
                chains.push(current);
                continue;
            }
            var tail = current[current.length - 1];
            if (Math.hypot(tail.x - seg.x0, tail.y - seg.y0) <= EPS) {
                current.push({ x: seg.x1, y: seg.y1 });
            } else {
                current = [{ x: seg.x0, y: seg.y0 }, { x: seg.x1, y: seg.y1 }];
                chains.push(current);
            }
        }

        return chains;
    }

    function measureChainLength(chain) {
        var total = 0;
        for (var i = 1; i < chain.length; i++) {
            total += Math.hypot(chain[i].x - chain[i - 1].x, chain[i].y - chain[i - 1].y);
        }
        return total;
    }

    function sampleChainAtFraction(chain, fraction) {
        var totalLen = measureChainLength(chain);
        if (totalLen <= 0) {
            return null;
        }

        var target = totalLen * fraction;
        var walked = 0;

        for (var i = 1; i < chain.length; i++) {
            var a = chain[i - 1];
            var b = chain[i];
            var dx = b.x - a.x;
            var dy = b.y - a.y;
            var segLen = Math.hypot(dx, dy);
            if (segLen <= 0) {
                continue;
            }
            if (walked + segLen >= target || i === chain.length - 1) {
                var localT = Math.max(0, Math.min(1, (target - walked) / segLen));
                var angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
                // Normalize angle to (-90, 90] for upright left-to-right readability
                if (angleDeg <= -90) {
                    angleDeg += 180;
                } else if (angleDeg > 90) {
                    angleDeg -= 180;
                }
                return {
                    x: round2(a.x + dx * localT),
                    y: round2(a.y + dy * localT),
                    angleDeg: round2(angleDeg)
                };
            }
            walked += segLen;
        }

        return null;
    }

    function compareCandidates(a, b) {
        var aHasPrio = Number.isFinite(a.priority);
        var bHasPrio = Number.isFinite(b.priority);
        if (aHasPrio && bHasPrio && a.priority !== b.priority) {
            return a.priority - b.priority;
        }
        if (aHasPrio !== bHasPrio) {
            return aHasPrio ? -1 : 1;
        }
        if (b.visibleLength !== a.visibleLength) {
            return b.visibleLength - a.visibleLength;
        }
        if (a.text !== b.text) {
            return a.text < b.text ? -1 : 1;
        }
        return a.inputIndex - b.inputIndex;
    }

    /**
     * Deterministically project road labels into 2D window coordinates using
     * Cesium SceneTransforms.worldToWindowCoordinates.
     * Gated strictly on options.geometryOk === true && roads.length > 0.
     */
    function projectRoadLabels(sceneContext, roads, options) {
        var opts = isPlainObject(options) ? options : {};
        if (opts.geometryOk !== true || !Array.isArray(roads) || roads.length === 0) {
            return [];
        }

        var scene = sceneContext && sceneContext.scene ? sceneContext.scene : null;
        var camera = sceneContext && sceneContext.camera ? sceneContext.camera : (scene ? scene.camera : null);
        var Cesium = opts.Cesium || (sceneContext && sceneContext.Cesium) || (typeof window !== 'undefined' ? window.Cesium : null);
        var worldToWindow = getWorldToWindowFn(sceneContext, Cesium);

        if (!scene || !worldToWindow) {
            return [];
        }

        var width = opts.width || 2048;
        var height = opts.height || 1536;
        var defaultElevation = Number.isFinite(opts.defaultElevation) ? opts.defaultElevation : 100;
        var margin = opts.margin !== undefined ? opts.margin : 64;
        var maxLabels = opts.maxLabels !== undefined ? opts.maxLabels : 8;
        var fontSize = opts.fontSize !== undefined ? opts.fontSize : 26;

        var scaleX = 1;
        var scaleY = 1;
        if (scene.canvas && scene.canvas.clientWidth > 0 && scene.canvas.clientHeight > 0) {
            if (scene.canvas.clientWidth !== width) {
                scaleX = width / scene.canvas.clientWidth;
            }
            if (scene.canvas.clientHeight !== height) {
                scaleY = height / scene.canvas.clientHeight;
            }
        }

        var clipRect = {
            minX: margin,
            minY: margin,
            maxX: width - margin,
            maxY: height - margin
        };

        var candidates = [];

        for (var i = 0; i < roads.length; i++) {
            var road = roads[i];
            var text = resolveRoadLabelText(road);
            if (!text) {
                continue;
            }

            var polylines = extractRoadPolylines(road);
            if (polylines.length === 0) {
                continue;
            }

            var visibleLength = 0;
            var bestChain = null;
            var bestChainLength = 0;

            for (var pIdx = 0; pIdx < polylines.length; pIdx++) {
                var line = polylines[pIdx];
                var worldPts = [];
                for (var ptIdx = 0; ptIdx < line.length; ptIdx++) {
                    worldPts.push(toCartesian(line[ptIdx], scene, Cesium, defaultElevation));
                }

                var clippedSegments = [];
                for (var sIdx = 1; sIdx < worldPts.length; sIdx++) {
                    var nearClipped = clipWorldSegmentToNearPlane(worldPts[sIdx - 1], worldPts[sIdx], camera);
                    if (!nearClipped) {
                        continue;
                    }

                    var sp0 = projectPoint(nearClipped[0], scene, worldToWindow, scaleX, scaleY);
                    var sp1 = projectPoint(nearClipped[1], scene, worldToWindow, scaleX, scaleY);
                    if (!sp0 || !sp1) {
                        continue;
                    }

                    var seg2d = clipSegmentToRect(sp0.x, sp0.y, sp1.x, sp1.y, clipRect);
                    if (seg2d) {
                        clippedSegments.push(seg2d);
                    }
                }

                var chains = buildChainsFromSegments(clippedSegments);
                for (var cIdx = 0; cIdx < chains.length; cIdx++) {
                    var chainLen = measureChainLength(chains[cIdx]);
                    visibleLength += chainLen;
                    if (chainLen > bestChainLength) {
                        bestChainLength = chainLen;
                        bestChain = chains[cIdx];
                    }
                }
            }

            if (visibleLength < MIN_VISIBLE_LENGTH_PX || !bestChain) {
                continue;
            }

            candidates.push({
                id: road.id !== undefined ? road.id : (road.osm_id !== undefined ? road.osm_id : 'road_' + i),
                text: text,
                priority: Number.isFinite(road.priority) ? road.priority : NaN,
                visibleLength: visibleLength,
                bestChain: bestChain,
                inputIndex: i
            });
        }

        candidates.sort(compareCandidates);

        var placements = [];
        var seenText = Object.create(null);
        var charWidth = fontSize * 0.68;
        var padX = 18;
        var padY = 8;

        for (var k = 0; k < candidates.length && placements.length < maxLabels; k++) {
            var candidate = candidates[k];
            var dedupeKey = candidate.text.toLowerCase();
            if (seenText[dedupeKey]) {
                continue;
            }

            var boxWidth = Math.ceil(candidate.text.length * charWidth + padX * 2);
            var boxHeight = Math.ceil(fontSize + padY * 2);

            for (var fIdx = 0; fIdx < PLACEMENT_FRACTIONS.length; fIdx++) {
                var sample = sampleChainAtFraction(candidate.bestChain, PLACEMENT_FRACTIONS[fIdx]);
                if (!sample) {
                    continue;
                }

                var bbox = computeLabelBbox(sample.x, sample.y, boxWidth, boxHeight, sample.angleDeg, BBOX_PAD);
                if (!bboxInsideRect(bbox, width, height, VIEWPORT_EDGE_PAD)) {
                    continue;
                }

                var collides = false;
                for (var placedIdx = 0; placedIdx < placements.length; placedIdx++) {
                    if (bboxesOverlap(bbox, placements[placedIdx].bbox)) {
                        collides = true;
                        break;
                    }
                }
                if (collides) {
                    continue;
                }

                seenText[dedupeKey] = true;
                placements.push({
                    id: candidate.id,
                    text: candidate.text,
                    x: sample.x,
                    y: sample.y,
                    angleDeg: sample.angleDeg,
                    boxWidth: boxWidth,
                    boxHeight: boxHeight,
                    fontSize: fontSize,
                    bbox: bbox
                });
                break;
            }
        }

        return placements;
    }

    return {
        extractRoadContext: extractRoadContext,
        resolveRoadLabelText: resolveRoadLabelText,
        extractRoadPolylines: extractRoadPolylines,
        clipSegmentToRect: clipSegmentToRect,
        computeLabelBbox: computeLabelBbox,
        projectRoadLabels: projectRoadLabels
    };
}));
