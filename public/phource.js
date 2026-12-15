// phource.js — Main visualization engine
// Combines gource's time-based animation with per-user commit actors
// and city-blocks' loc-proportional file volumes (volume = loc^3)
//
// Log format (extended gource custom log):
//   timestamp|username|action|filepath|loc|count|colour_hex
//   action: A (added), M (modified), D (deleted)

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { parseLogText } from './js/logparse.js';
import { buildLocSeriesData, formatLoc } from './js/locseries.js';
import { buildStatsData } from './js/statsmodel.js';
import { drawLocChartTo } from './js/locchartdraw.js';
import { parsePrUrl, buildPrLogLines, buildSnapshotLines } from './js/prlog.js';
import { encodeGif } from './js/gifenc.js';

// === Constants ===
const POWER_CONSTANT_P = 0.2;
const PADDING = 20;
const ITEM_SPACING = 10;
const FOUNDATION_HEIGHT = 5;
const MIN_VISIBLE_BUILDING_DIMENSION = 1.0;
const MIN_LAYOUT_DIMENSION = 5;
const BASE_FOUNDATION_COLOR = new THREE.Color(0xdddddd);
const FOUNDATION_DARKEN_PER_LEVEL = 0.08;
const GROUND_MATERIAL_COLOR = 0x0d2818;
const SECONDS_PER_COMMIT = 0.5;  // Each commit batch visible for 0.5s — middle ground between too-fast (30 days/sec) and too-slow (3s/commit)
const USER_IDLE_TIME = 6.0;
const BEAM_DURATION = 1.2;
const BEAM_FOLLOW_TREE = false;
const BEAM_LINE_WIDTH = 2;
const BEAM_OPACITY = 0.85;            // Brighter with additive blending
const BEAM_PROPAGATION_TIME = 0.15;   // 15% of duration for fast path reveal
const LERP_FACTOR = 0.12;
const DIR_LAYOUT_LERP = 0.08;
const USER_MAX_SPEED = 300.0;        // Max speed (units/sec) — gource-like
const USER_ACCEL = 400.0;            // Acceleration toward target
const USER_DAMPING = 0.92;           // Velocity damping (air resistance) — <1.0
const USER_HEIGHT = 8.0;             // Base height above ground
const USER_IDLE_DRIFT = 12.0;        // Max speed for idle drift when no actions
const USER_TUMBLE_SPEED = 0.4;       // Tumble rotation (rad/s) for wireframe tetrahedron
const GLOBAL_SCALE = 0.3;

// === Layout constants (static — no rotation) ===
const ORBIT_RADIUS_PER_FILE = 40;
const ORBIT_DIR_RADIUS = 1600;         // Radius for child directory placement (gource: wider spacing)
const ORBIT_FILE_RADIUS = 400;         // Inner radius for file placement
const MIN_FILE_GAP = 40;               // Minimum gap between adjacent file spheres

// === Sphere visualization constants ===
const SPHERE_SEGMENTS = 6;
const FILE_SPHERE_RADIUS = 0.15;
const DIR_SPHERE_RADIUS = 8;

// === Global state ===
let scene, camera, renderer, controls;
let raycaster, mouse, tooltipElement, loadingElement, dateElement, intersectedObject = null;
const pickableObjects = [];
let clock;

let root = null;
let fileMap = new Map();
const users = new Map();
const beamActions = [];
// Beam visual pool: beam Line + glow sphere meshes are reused across actions
// instead of allocated/disposed per action (and per frame). See
// acquireBeamVisual/releaseBeamVisual near createBeamAction.
const beamPool = [];
let beamPoolCreated = 0;
let beamPoolSkipped = 0;
const MAX_ACTIVE_BEAMS = 512;   // bound concurrent beam draw calls on huge batches
const BEAM_POINTS_CAP = 64;     // max vertices in a pooled beam line buffer
let _beamGlowGeo = null;        // shared glow sphere geometry (created lazily)
const _beamScratchPts = [];     // reused Vector3s for per-frame beam path points
for (let _bi = 0; _bi < BEAM_POINTS_CAP; _bi++) _beamScratchPts.push(new THREE.Vector3());
const _beamOffsetMap = new Map();  // fullPath -> offset index (per-file grouping)

// File sphere tracking (InstancedMesh for performance: 1 draw call for all files)
let fileInstancedMesh = null;
let fileInstanceCount = 0;
const fileInstanceNodes = []; // instanceId -> fileNode
const FILE_INSTANCES_CAPACITY_MIN = 3000;
let fileInstanceCapacity = FILE_INSTANCES_CAPACITY_MIN;  // raised from the loaded log at load time

let logEntries = [];
let loadedBranches = [];
let primaryBranch = null;  // Set to first branch loaded — files get no prefix
let commitIndex = 0;
let simTime = 0;
let simStarted = false;
let treeDirty = false;
let maxCommitCount = 1;
let cameraNeedsAutoFit = false;
let lastUserInteraction = 0;
// Auto-fit only when user hasn't interacted for 2 seconds
const AUTO_FIT_COOLDOWN = 2000;
let dtSum = 0;
let frameCount = 0;
let _timeSinceLastCommit = 0;
let _cameraTargetY = null;  // null = no pending lerp target
let cameraMode = 'auto';    // 'auto' (predictive zoom+bounce) | 'locked' (frozen) | 'free' (manual, no auto-fit)

// === Disney bounce zoom state ===
let _bounceActive = false;
let _bounceStartTime = 0;
let _bounceTargetY = 0;
let _bounceAmplitude = 0;
let _lastBounceEndTime = 0; // tracks when last bounce completed for cooldown
let _lastPredictY = null;
// Pre-computed max directory depth for remaining commits (for zoom planning)
// _maxDirDepthRemaining[i] = max dir depth across commits[i+1..end]
let _maxDirDepthRemaining = [];
const BOUNCE_DURATION = 700;  // ms — slowed slightly for smoother feel
const BOUNCE_THRESHOLD = 0.008; // 0.8% change in target distance to trigger bounce
const BOUNCE_OVERSHOOT = 0.05; // 5% overshoot past target
const BOUNCE_COOLDOWN = 500; // ms between bounce triggers to prevent clustering

// Road (connection line) state — Ikeda: thin white wireframe lines
let roadLines = [];
const ROAD_COLOR = 0xffffff;
const ROAD_OPACITY = 0.4;
const ROAD_LINE_WIDTH = 1;

// === Initial fog-lift animation constants ===
const INITIAL_FADE_DURATION = 2.5;   // Total fade-in time (seconds)
const INITIAL_FADE_DELAY = 0.3;      // Delay before starting fade (seconds)

// Scrubber state
let isScrubbing = false;
let simPaused = false;
let _initialFadeStart = 0;
let _initialFadeComplete = true;
let _initialFadeMaxRadius = 1;
let minTimestamp = 0;
let maxTimestamp = 0;
let scrubberElement = null;
let scrubberDateElement = null;

// === Total LOC history chart state (upper-right overlay) ===
// locSeries: one point per distinct timestamp (after that batch is applied)
// locTotalByEntry[i]: live total LOC after logEntries[i] is applied (index-aligned
// with logEntries, so the cursor for any commitIndex is exact even mid-batch)
let locSeries = [];
let locTotalByEntry = [];
let locSeriesMax = 0;
let locChartCanvas = null;
let locChartCtx = null;
let _locChartLastDrawnIndex = -1;
let locHover = null;  // series point under the mouse on the LOC chart

// === Playback / stats / selection state (P1) ===
let playbackSpeed = 1;
let batchByDay = false;
let fileSizeBoost = 1;              // >1 only for tiny repos (set in calculateOrbitalLayout)
let focusAuthor = null;             // username to isolate, or null = all
let selectedNode = null;            // file/dir node shown in the stats panel
let selectionHalo = null;
const perFileStats = new Map();     // branch-prefixed path -> lifetime stats
const perAuthorStats = new Map();   // username -> lifetime stats
let topChurnedFiles = [];
let topAuthors = [];
let mediaRecorder = null;
let recordedChunks = [];

function focusDimFactor(name) {
    return (!focusAuthor || name === focusAuthor) ? 1 : 0.12;
}

// === Force-directed layout state ===
let forceLayoutNodes = [];
let forceSimRunning = false;
let forceCooling = 1.0;

// === Utility functions ===

function calculateHeightPower(x, k, p) {
    if (k < 0 && p % 1 !== 0) return NaN;
    if (x < 0) x = 0;
    const kValue = (k < 0 && p % 2 === 0) ? Math.abs(k) : k;
    return x * Math.pow(kValue, p);
}

function calculateWidthPower(x, k, p) {
    const power = -p / 2;
    if (k < 0 && power % 1 !== 0) return NaN;
    if (x < 0) x = 0;
    const kValue = (k < 0 && power % 2 === 0) ? Math.abs(k) : k;
    return x * Math.pow(kValue, power);
}

function calculateFileDimensions(loc, count) {
    if (loc <= 0 || count <= 0) {
        return {
            width: MIN_LAYOUT_DIMENSION * GLOBAL_SCALE,
            depth: MIN_LAYOUT_DIMENSION * GLOBAL_SCALE,
            height: MIN_VISIBLE_BUILDING_DIMENSION * GLOBAL_SCALE,
        };
    }
    const effectiveCount = Math.max(count, Number.EPSILON);
    const wRaw = calculateWidthPower(loc, effectiveCount, POWER_CONSTANT_P);
    const dRaw = calculateWidthPower(loc, effectiveCount, POWER_CONSTANT_P);
    const hRaw = calculateHeightPower(loc, effectiveCount, POWER_CONSTANT_P);
    return {
        width:  Math.max(isNaN(wRaw) ? MIN_LAYOUT_DIMENSION : wRaw, MIN_LAYOUT_DIMENSION) * GLOBAL_SCALE,
        depth:  Math.max(isNaN(dRaw) ? MIN_LAYOUT_DIMENSION : dRaw, MIN_LAYOUT_DIMENSION) * GLOBAL_SCALE,
        height: Math.max(isNaN(hRaw) ? MIN_VISIBLE_BUILDING_DIMENSION : hRaw, MIN_VISIBLE_BUILDING_DIMENSION) * GLOBAL_SCALE,
    };
}

function formatDate(timestamp) {
    const date = new Date(timestamp * 1000);
    return date.toLocaleDateString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
        hour: '2-digit', minute: '2-digit',
    });
}

// === Tree data structures ===

function createDirNode(name, fullPath, depth) {
    return {
        name, fullPath, childDirectories: [], childFiles: [],
        loc: 0, count: 0, isDirectory: true, depth,
        calculatedOuterWidth: 0, calculatedOuterDepth: 0,
        foundationHeight: FOUNDATION_HEIGHT * GLOBAL_SCALE,
        innerWidth: 0, innerDepth: 0,
        prelimX: 0, prelimZ: 0, renderOffsetX: 0, renderOffsetZ: 0,
        buildingWidth: 0, buildingDepth: 0,
        mesh: null,
        targetPos: new THREE.Vector3(0, 0, 0),
    };
}

function createFileNode(name, fullPath, loc, count, colourHex, depth, actionType) {
    const dims = calculateFileDimensions(loc, count);
    return {
        name, fullPath, loc, count, colourHex: colourHex || '',
        actionType: actionType || 'A',
        isDirectory: false, depth, heat: 0,
        buildingWidth: dims.width, buildingDepth: dims.depth, buildingHeight: dims.height,
        mesh: null,
        targetPos: new THREE.Vector3(0, 0, 0),
        forceSize: Math.min(Math.max(Math.max(dims.width, dims.depth), 10), 100),
        currentAlpha: 0, targetAlpha: 1, fadingOut: false, pendingRemoval: false,
        parentDir: null,
    };
}

function initTree() {
    root = createDirNode('(root)', '', 0);
    fileMap.clear();
    treeDirty = true;
}

function findOrCreateDir(filepath) {
    const parts = filepath.split('/');
    parts.pop();
    let currentDir = root;
    const pathSegments = [];
    for (const partName of parts) {
        if (!partName) continue;
        pathSegments.push(partName);
        let dir = currentDir.childDirectories.find(d => d.name === partName);
        if (!dir) {
            dir = createDirNode(partName, pathSegments.join('/'), currentDir.depth + 1);
            dir.parentDir = currentDir;
            currentDir.childDirectories.push(dir);
            // Tree structure changed — mark dirty so rebuildLayout repositions
            // this new directory (and all others) to correct radial positions
            treeDirty = true;
        }
        currentDir = dir;
    }
    return currentDir;
}

function getNodeByPath(filepath) {
    const parts = filepath.split('/');
    parts.pop();
    let currentDir = root;
    for (const partName of parts) {
        if (!partName) continue;
        const dir = currentDir.childDirectories.find(d => d.name === partName);
        if (!dir) return null;
        currentDir = dir;
    }
    return currentDir;
}

function addFileToTree(filepath, loc, count, colourHex, actionType) {
    const parts = filepath.split('/');
    const fileName = parts.pop();
    if (!fileName) return null;
    const parentDir = findOrCreateDir(filepath);
    let fileNode = parentDir.childFiles.find(f => f.name === fileName);
    if (fileNode) {
        fileNode.loc = loc;
        fileNode.count = count;
        fileNode.colourHex = colourHex || '';
        if (actionType) fileNode.actionType = actionType;
        // Re-activate file that was previously deleted (action='D' then 'A'/'M')
        fileNode.targetAlpha = 1;
        fileNode.fadingOut = false;
        fileNode.pendingRemoval = false;
    } else {
        fileNode = createFileNode(fileName, filepath, loc, count, colourHex, parentDir.depth + 1, actionType);
        parentDir.childFiles.push(fileNode);
        fileNode.parentDir = parentDir;
        // treeDirty is set by findOrCreateDir when new directories are created.
        // New files in existing directories join the simulation directly —
        // no layout rebuild needed for files alone.
        // Position new file near parent directory to avoid starting at origin
        fileNode.targetPos.copy(parentDir.targetPos);
        const offset = (parentDir.forceSize || 50) + (fileNode.forceSize || 10) + MIN_FILE_GAP;
        const angle = Math.random() * Math.PI * 2;
        fileNode.targetPos.x += Math.cos(angle) * offset;
        fileNode.targetPos.z += Math.sin(angle) * offset;
        // Add to force layout so it participates in repulsion immediately
        if (forceLayoutNodes && forceLayoutNodes.indexOf(fileNode) === -1) {
            forceLayoutNodes.push(fileNode);
            fileNode.vx = (Math.random() - 0.5) * 0.5;
            fileNode.vz = (Math.random() - 0.5) * 0.5;
            fileNode.fx = 0; fileNode.fz = 0;
        }
    }
    fileMap.set(filepath, fileNode);
    return fileNode;
}

function removeFileFromTree(filepath) {
    const fileNode = fileMap.get(filepath);
    if (!fileNode) return null;
    const parts = filepath.split('/');
    parts.pop();
    let currentDir = root;
    for (const partName of parts) {
        if (!partName) continue;
        const dir = currentDir.childDirectories.find(d => d.name === partName);
        if (!dir) return null;
        currentDir = dir;
    }
    const idx = currentDir.childFiles.findIndex(f => f.fullPath === filepath);
    if (idx !== -1) currentDir.childFiles.splice(idx, 1);
    fileMap.delete(filepath);
    // Prune empty directories up the tree so the constellation reflects
    // the actual repo structure at each commit. Without this, directories
    // whose files have all been deleted remain as phantom spheres with
    // dangling road lines in the constellation.
    pruneEmptyDirectories(currentDir);
    treeDirty = true;
    return fileNode;
}

function pruneEmptyDirectories(dirNode) {
    let dir = dirNode;
    while (dir && dir !== root && dir.isDirectory) {
        if (dir.childFiles.length === 0 && dir.childDirectories.length === 0) {
            // Directory is empty — remove its mesh from the scene
            if (dir.mesh) {
                scene.remove(dir.mesh);
                if (dir.mesh.geometry) dir.mesh.geometry.dispose();
                if (dir.mesh.material) dir.mesh.material.dispose();
                dir.mesh = null;
            }
            // Remove from parent's childDirectories
            const parent = dir.parentDir;
            if (parent) {
                const dirIdx = parent.childDirectories.indexOf(dir);
                if (dirIdx !== -1) parent.childDirectories.splice(dirIdx, 1);
            }
            dir = parent; // Continue checking up the tree
        } else {
            break; // Directory still has content, stop pruning
        }
    }
}

function forceProcessPendingRemovals() {
    // Immediately clean up all files in deferred-removal state (pendingRemoval=true)
    // without waiting for fade-out animation. Called when simulation ends to
    // ensure the constellation is fully pruned before settling.
    if (!root || !fileInstancedMesh) return;
    const toRemove = [];
    (function walk(node) {
        if (!node || !node.isDirectory) return;
        node.childFiles.forEach(f => {
            if (f.pendingRemoval) {
                // Hide the instance immediately (skip fade-out)
                if (f.instanceId !== undefined) {
                    const id = f.instanceId;
                    fileInstancedMesh.setMatrixAt(id, new THREE.Matrix4());
                    fileInstancedMesh.instanceMatrix.needsUpdate = true;
                    fileInstanceNodes[id] = null;
                    f.instanceId = undefined;
                }
                toRemove.push(f.fullPath);
            }
        });
        node.childDirectories.forEach(walk);
    })(root);
    toRemove.forEach(fp => {
        // removeFileFromTree will also call pruneEmptyDirectories
        removeFileFromTree(fp);
    });
    if (toRemove.length > 0) {
        treeDirty = true;
    }
}

// === Directory stats ===

function calculateDirectoryStats(dirNode) {
    let totalLoc = 0;
    let totalCount = 0;
    dirNode.childFiles.forEach(file => {
        totalLoc += file.loc;
        totalCount += file.count;
    });
    dirNode.childDirectories.forEach(childDir => {
        calculateDirectoryStats(childDir);
        totalLoc += childDir.loc;
        totalCount += childDir.count;
    });
    dirNode.loc = totalLoc;
    dirNode.count = totalCount;
}

// === Force-directed layout (constellation style) ===

function calculateNodeDimensions(node) {
    if (!node) return;
    if (node.isDirectory) {
        const dirSize = Math.max(Math.sqrt(Math.max(node.loc, 1)) * 15 * GLOBAL_SCALE, PADDING * 2);
        node.calculatedOuterWidth = dirSize;
        node.calculatedOuterDepth = dirSize;
        node.foundationHeight = FOUNDATION_HEIGHT * GLOBAL_SCALE;
        node.forceSize = Math.min(Math.max(Math.sqrt(Math.max(node.loc, 1)) * 2, 10), 100);
        const children = [...(node.childFiles || []), ...(node.childDirectories || [])];
        children.forEach(child => calculateNodeDimensions(child));
    } else {
        const dims = calculateFileDimensions(Math.max(node.loc, 1), Math.max(node.count, 1));
        // fileSizeBoost > 1 only for very small repos (see calculateOrbitalLayout):
        // bigger blocks keep tiny repos visually present instead of specks.
        node.buildingHeight = Math.max(dims.height * fileSizeBoost, MIN_VISIBLE_BUILDING_DIMENSION);
        node.buildingWidth = Math.max(dims.width * fileSizeBoost, MIN_LAYOUT_DIMENSION);
        node.buildingDepth = Math.max(dims.depth * fileSizeBoost, MIN_LAYOUT_DIMENSION);
        // forceSize: used for layout spacing and visual scale. Derive from
        // the file dimensions (already GLOBAL_SCALE'd) with a sane floor so
        // small files are still visible and don't jitter during settling.
        node.forceSize = Math.min(Math.max(Math.max(dims.width, dims.depth), 10), 100);
    }
}

function collectLayoutNodes(node, out) {
    if (!node || !node.isDirectory) return;
    out.push(node);
    node.childFiles.forEach(f => out.push(f));
    node.childDirectories.forEach(child => collectLayoutNodes(child, out));
}

function calculateOrbitalLayout(rootNode) {
    if (!rootNode) return;
    // Small-repo presence: boost file sizes (<=2.2x, sqrt-scaled) and shrink
    // ring spacing below 600 files; both are exact no-ops at/above 600
    // files so large-repo layouts (e.g. tnom) are unchanged.
    const totalFiles = fileMap ? fileMap.size : 0;
    fileSizeBoost = (totalFiles > 0 && totalFiles < 600)
        ? Math.min(2.2, Math.sqrt(600 / totalFiles)) : 1;
    calculateNodeDimensions(rootNode);
    // Root at exact origin
    rootNode.targetPos = new THREE.Vector3(0, 0, 0);
    rootNode.parentDir = null;
    rootNode.forceSize = Math.min(rootNode.forceSize || 50, 100);

    // IDEA 1: Angular Sector Tree — sunburst-style layout.
    // Directories allocated proportional angular sectors from parent's
    // range (proportional to subtree LOC). Files placed within parent's
    // angular sector on concentric arcs. Depth determines ring radius.
    rootNode.depth = 0;
    rootNode.startAngle = 0;
    rootNode.endAngle = Math.PI * 2;

    // Scale-aware ring spacing (see fileSizeBoost above).
    const ringSpacing = Math.max(350, Math.min(ORBIT_DIR_RADIUS,
        ORBIT_DIR_RADIUS * Math.sqrt(Math.max(totalFiles, 1) / 600)));

    (function placeTreeSector(node, depth, startAngle, endAngle) {
        const sectorAngle = endAngle - startAngle;
        const centerAngle = (startAngle + endAngle) / 2;
        node.depth = depth;
        node.startAngle = startAngle;
        node.endAngle = endAngle;

        // Place directory on concentric ring by depth
        if (depth > 0) {
            const radius = ringSpacing * depth;
            node.targetPos = new THREE.Vector3(
                Math.cos(centerAngle) * radius,
                0,
                Math.sin(centerAngle) * radius
            );
            node.orbitRadius = radius;
        }

        const childDirs = node.childDirectories || [];
        const files = node.childFiles || [];

        // Weight child directories by subtree LOC for proportional allocation
        let dirLocTotal = 0;
        childDirs.forEach(d => { dirLocTotal += Math.max(d.loc || 1, 1); });

        if (dirLocTotal > 0) {
            let angleCursor = startAngle;
            childDirs.forEach(child => {
                child.parentDir = node;
                const childWeight = Math.max(child.loc || 1, 1);
                const childSector = (childWeight / dirLocTotal) * sectorAngle;
                placeTreeSector(child, depth + 1, angleCursor, angleCursor + childSector);
                angleCursor += childSector;
            });
        }

        // Place files on concentric rings around the directory sphere.
        // Using rings (not a single cluster) prevents file-file overlaps,
        // so resolveOverlaps doesn't need to push files (and directories)
        // far from their orbital positions — preserving road line structure.
        if (files.length > 0) {
            const nodeSize = (node.forceSize || 50) / 2;
            const baseRadius = nodeSize + 20;  // Just past the directory sphere
            const sorted = [...files].sort((a, b) => {
                const as = Math.max(a.buildingWidth, a.buildingDepth);
                const bs = Math.max(b.buildingWidth, b.buildingDepth);
                return bs - as;
            });

            const anchorX = node.targetPos.x;
            const anchorZ = node.targetPos.z;

            // Place files on concentric rings around the directory sphere.
            // Each ring holds as many files as its circumference allows.
            // Largest files placed first (inner rings) for stability.
            let ring = 0;
            let placed = 0;
            for (let j = 0; j < sorted.length; j++) {
                const file = sorted[j];
                file.parentDir = node;
                // Cap the radial offset contribution: a vendored mega-file
                // (buildingWidth in the tens of thousands) would otherwise
                // be exiled far outside the scene, stretching bounds and
                // shrinking everything else in the auto-fit camera.
                const fileSize = Math.min(Math.max(file.buildingWidth, file.buildingDepth), 300);
                const ringRadius = baseRadius + ring * (MIN_FILE_GAP * 2);
                const capacity = Math.max(1, Math.floor((2 * Math.PI * ringRadius) / (MIN_FILE_GAP * 2)));
                if (placed >= capacity) {
                    ring++;
                    placed = 0;
                }
                const angle = (placed / capacity) * Math.PI * 2;
                const r = ringRadius + fileSize / 2 + MIN_FILE_GAP;
                file.targetPos = new THREE.Vector3(
                    anchorX + Math.cos(angle) * r,
                    node.foundationHeight + file.buildingHeight / 2,
                    anchorZ + Math.sin(angle) * r
                );
                file.orbitRadius = Math.sqrt(
                    file.targetPos.x ** 2 + file.targetPos.z ** 2
                );
            }
        }
    })(rootNode, 0, 0, Math.PI * 2);

    // Collect nodes for resolve/ bounds
    forceLayoutNodes = [];
    (function collect(node) {
        if (!node || !node.targetPos) return;
        forceLayoutNodes.push(node);
        if (node.isDirectory) {
            node.childFiles.forEach(collect);
            node.childDirectories.forEach(collect);
        }
    })(rootNode);

    computeSceneBounds();
    forceFrameCount = 0;
    // Minimal settle during sim playback — just enough to place nodes.
    // Depth-layered rings keep directories on concentric circles;
    // resolveOverlaps only pushes overlapping nodes apart along their axis,
    // preserving the ring structure. No stepForceLayout needed.
    forceCooling = 1.0;
    // Large repos: fewer passes here — settleCompleteLayout continues
    // asynchronously, and scrubbing must stay responsive.
    resolveOverlaps(forceLayoutNodes && forceLayoutNodes.length > 3000 ? 3 : 10);
    forceCooling = 0.0;
    rootNode.targetPos.set(0, 0, 0);
}

// Static layout — no rotation.  Nodes stay exactly where
// calculateOrbitalLayout placed them.
function stepOrbitalLayout(dt) {
    return;
}

// Overlap resolution: spatial grid O(n·k) with 5 inner passes.
// Rebuilds grid each pass since positions change.
// IMPORTANT: only pushes FILE nodes (not directories) to preserve the
// orbital angular ordering of directory nodes. Pushing directories would
// cause road lines (parent-child connections) to cross each other.
function resolveOverlaps(maxPasses = 10) {
    if (!forceLayoutNodes || forceLayoutNodes.length === 0) {
        if (!root || !root.targetPos) return;
        forceLayoutNodes = [];
        (function collect(node) {
            if (!node || !node.targetPos) return;
            forceLayoutNodes.push(node);
            if (node.isDirectory) {
                node.childFiles.forEach(collect);
                node.childDirectories.forEach(collect);
            }
        })(root);
    }
    if (forceLayoutNodes.length < 2) return;
    const nodes = forceLayoutNodes;
    const n = nodes.length;
    let maxForceSize = 10;
    for (let i = 0; i < n; i++) {
        const fs2 = nodes[i].forceSize || 10;
        if (fs2 > maxForceSize) maxForceSize = fs2;
    }
    const cellSize = maxForceSize + MIN_FILE_GAP + 50;
    const pushX = new Float64Array(n);
    const pushZ = new Float64Array(n);
    const cellKey = (cx, cz) => (cx * 73856093) ^ (cz * 19349663);
    let lastOverlaps = 0;
    for (let pass = 0; pass < maxPasses; pass++) {
        // Rebuild grid each pass (positions have moved). Files only.
        const grid = new Map();
        for (let i = 0; i < n; i++) {
            const a = nodes[i];
            if (!a || a === root || a.isDirectory) continue;
            const cx = Math.floor(a.targetPos.x / cellSize);
            const cz = Math.floor(a.targetPos.z / cellSize);
            const key = cellKey(cx, cz);
            let cell = grid.get(key);
            if (!cell) { grid.set(key, []); cell = grid.get(key); }
            cell.push(i);
        }
        for (let i = 0; i < n; i++) { pushX[i] = 0; pushZ[i] = 0; }
        let overlapPairs = 0;
        for (let i = 0; i < n; i++) {
            const a = nodes[i];
            if (!a || a === root) continue;
            const aSize = a.forceSize || 10;
            const cx = Math.floor(a.targetPos.x / cellSize);
            const cz = Math.floor(a.targetPos.z / cellSize);
            // cellSize >= largest node diameter, so 3x3 cells always
            // contain every node within overlap reach of this one.
            const reach = 1;
            for (let gx = -reach; gx <= reach; gx++) {
                for (let gz = -reach; gz <= reach; gz++) {
                    const cell = grid.get(cellKey(cx + gx, cz + gz));
                    if (!cell) continue;
                    for (let k = 0; k < cell.length; k++) {
                        const j = cell[k];
                        if (j <= i) continue;
                        const b = nodes[j];
                        if (!b || b === root) continue;
                        const bSize = b.forceSize || 10;
                        const dx = b.targetPos.x - a.targetPos.x;
                        const dz = b.targetPos.z - a.targetPos.z;
                        const distSq = dx * dx + dz * dz;
                        const minDist = (aSize + bSize) / 2 + MIN_FILE_GAP;
                        if (distSq < (minDist - 1) * (minDist - 1)) {
                            overlapPairs++;
                            if (distSq > 0.01) {
                                const dist = Math.sqrt(distSq);
                                const overlap = minDist - dist;
                                const nx = dx / dist, nz = dz / dist;
                                pushX[i] -= nx * overlap * 0.5;
                                pushZ[i] -= nz * overlap * 0.5;
                                pushX[j] += nx * overlap * 0.5;
                                pushZ[j] += nz * overlap * 0.5;
                            } else {
                                const angle = ((i * 0.1) + (j * 0.1)) * Math.PI * 2;
                                const nx = Math.cos(angle), nz = Math.sin(angle);
                                pushX[i] -= nx * minDist * 0.5;
                                pushZ[i] -= nz * minDist * 0.5;
                                pushX[j] += nx * minDist * 0.5;
                                pushZ[j] += nz * minDist * 0.5;
                            }
                        }
                    }
                }
            }
        }
        let maxPush = 0;
        for (let i = 0; i < n; i++) {
            const d = nodes[i];
            if (!d || d === root || d.isDirectory) continue;
            d.targetPos.x += pushX[i];
            d.targetPos.z += pushZ[i];
            const pm = Math.abs(pushX[i]) + Math.abs(pushZ[i]);
            if (pm > maxPush) maxPush = pm;
        }
        // Stop when clean, or when pushes have converged (dense clusters
        // can retain overlaps whose forces balance out — more passes
        // would only burn time without moving anything visibly).
        lastOverlaps = overlapPairs;
        if (overlapPairs === 0 || maxPush < 0.01) return overlapPairs;
    }
    return lastOverlaps;
}

function computeSceneBounds() {
    if (!root || forceLayoutNodes.length === 0) return;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    forceLayoutNodes.forEach(d => {
        minX = Math.min(minX, d.targetPos.x - (d.forceSize || 10));
        maxX = Math.max(maxX, d.targetPos.x + (d.forceSize || 10));
        minZ = Math.min(minZ, d.targetPos.z - (d.forceSize || 10));
        maxZ = Math.max(maxZ, d.targetPos.z + (d.forceSize || 10));
    });
    root.calculatedOuterWidth = Math.max(maxX - minX, 100);
    root.calculatedOuterDepth = Math.max(maxZ - minZ, 100);
}

function stepForceLayout(noCooldown) {
    if (!forceLayoutNodes || forceLayoutNodes.length < 2) return;
    const nodes = forceLayoutNodes;
    const n = nodes.length;
    const scale = forceCooling; // cooling: 1.0 → 0.3 over time
    let maxForceSize = 10;
    for (let i = 0; i < n; i++) {
        const fs = nodes[i].forceSize || 10;
        if (fs > maxForceSize) maxForceSize = fs;
    }
    const cutoff = maxForceSize + MIN_FILE_GAP + 100;
    const cutoffSq = cutoff * cutoff;
    const cellSize = cutoff;

    // Spatial grid: O(n·k) repulsion instead of O(n²). cellSize >= cutoff
    // guarantees any within-range pair is in adjacent or same cell.
    const grid = new Map();
    const cellX = new Int32Array(n);
    const cellZ = new Int32Array(n);
    for (let i = 0; i < n; i++) {
        const a = nodes[i];
        if (!a || a === root) continue;
        const cx = Math.floor(a.targetPos.x / cellSize);
        const cz = Math.floor(a.targetPos.z / cellSize);
        cellX[i] = cx;
        cellZ[i] = cz;
        const key = cx + ',' + cz;
        let cell = grid.get(key);
        if (!cell) { grid.set(key, []); cell = grid.get(key); }
        cell.push(i);
    }

    // Compute forces
    const fx = new Float64Array(n);
    const fz = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        const a = nodes[i];
        if (!a || a === root) continue;
        const aSize = a.forceSize || 10;
        // Parent-child attraction: weak spring with adaptive ideal distance.
        // Gentle pull toward parent prevents drift while letting repulsion
        // determine actual spacing — gource-style physics without fixed orbits.
        if (a.parentDir && a.parentDir.targetPos) {
            const pdx = a.parentDir.targetPos.x - a.targetPos.x;
            const pdz = a.parentDir.targetPos.z - a.targetPos.z;
            const pdist = Math.sqrt(pdx * pdx + pdz * pdz) || 0.01;
            const idealDist = (a.forceSize || 10) + (a.parentDir.forceSize || 50) + MIN_FILE_GAP * 2;
            const springForce = (pdist - idealDist) * 0.001 * scale;
            fx[i] += (pdx / pdist) * springForce;
            fz[i] += (pdz / pdist) * springForce;
        }
        // Repulsion: check 3×3 neighborhood of grid cells
        const cx = cellX[i];
        const cz = cellZ[i];
        for (let gx = -1; gx <= 1; gx++) {
            for (let gz = -1; gz <= 1; gz++) {
                const key = (cx + gx) + ',' + (cz + gz);
                const cell = grid.get(key);
                if (!cell) continue;
                for (let k = 0; k < cell.length; k++) {
                    const j = cell[k];
                    if (j <= i) continue;
                    const b = nodes[j];
                    if (!b || b === root) continue;
                    const bSize = b.forceSize || 10;
                    const dx = b.targetPos.x - a.targetPos.x;
                    const dz = b.targetPos.z - a.targetPos.z;
                    const distSq = dx * dx + dz * dz;
                    if (distSq > cutoffSq) continue;
                    const minDist = (aSize + bSize) / 2 + MIN_FILE_GAP;
                    if (distSq < minDist * minDist && distSq > 0.01) {
                        const dist = Math.sqrt(distSq);
                        const force = (minDist - dist) * 2.0 * scale;
                        const nx = dx / dist, nz = dz / dist;
                        fx[i] -= nx * force; fz[i] -= nz * force;
                        fx[j] += nx * force; fz[j] += nz * force;
                    }
                }
            }
        }
    }

    // Apply forces with velocity damping (stable, no oscillation)
    // Strong fixed damping prevents velocity accumulation during playback
    const damping = 0.97 - 0.02 * scale;
    const maxVel = Math.min(50 * scale, 100);
    for (let i = 0; i < n; i++) {
        const a = nodes[i];
        if (!a || a === root) continue;
        a.vx = (a.vx || 0) * damping + fx[i];
        a.vz = (a.vz || 0) * damping + fz[i];
        // Clamp velocity to prevent over-spreading
        const speed = Math.sqrt(a.vx * a.vx + a.vz * a.vz);
        if (speed > maxVel) {
            a.vx *= maxVel / speed;
            a.vz *= maxVel / speed;
        }
        a.targetPos.x += a.vx;
        a.targetPos.z += a.vz;
    }
    // Cool down during playback (not during initial settling)
    if (!noCooldown) {
        forceCooling = Math.max(0.3, forceCooling * 0.997);
    }
}

let forceFrameCount = 0;

function stepOrbitalSimulation(dt) {
    if (isScrubbing) return;
    forceFrameCount++;
    // resolveOverlaps only during active settling — not during playback.
    // Running it during playback jitters small files and can push directory
    // nodes out of their orbital angular order, causing road lines to cross.
    if (forceSimRunning && forceFrameCount % 30 === 0) resolveOverlaps();
}

// Async chunked settling — runs initial 10 passes synchronously (layout is
// already good from calculateOrbitalLayout + 10 resolveOverlaps in rebuildLayout),
// then remaining passes in async chunks via setTimeout(0) to keep UI responsive.
// Total passes reduced from 500 to 30 for near-instant scrub response.
const SETTLE_TOTAL_PASSES = 50;
const SETTLE_SYNC_PASSES = 15;
const SETTLE_CHUNK_SIZE = 10;
let _settleRemaining = 0;
let _settlePassCap = 10;

async function settleCompleteLayout() {
    if (!root) return;
    forceSimRunning = true;
    forceCooling = 1.0;
    // Run initial passes synchronously for immediate layout quality.
    // Large repos get fewer sync passes (the async remainder still runs
    // the full count); scrubbing must stay responsive at scale.
    const largeRepo = forceLayoutNodes && forceLayoutNodes.length > 3000;
    const syncPasses = largeRepo ? 5 : SETTLE_SYNC_PASSES;
    _settlePassCap = largeRepo ? 3 : 10;
    for (let i = 0; i < syncPasses; i++) {
        if (resolveOverlaps(_settlePassCap) === 0) break;
    }
    // Remaining passes async to avoid blocking the main thread.
    // Large repos get a smaller total budget: at that scale the orbital
    // placement dominates and extra passes yield diminishing returns.
    const totalPasses = largeRepo ? 15 : SETTLE_TOTAL_PASSES;
    _settleRemaining = Math.max(0, totalPasses - syncPasses);
    if (_settleRemaining > 0) {
        _settleChunkAsync();
    } else {
        forceCooling = 0.0;
        if (root) root.targetPos.set(0, 0, 0);
        forceSimRunning = false;
        console.log('Layout settled. Overlaps:', window.__phourceDebug.overlapCount);
    }
}

function _settleChunkAsync() {
    // Time-sliced AND paced: ~8ms of work, then a 50ms breather so the
    // render loop keeps its frame rate while settling finishes.
    const deadline = performance.now() + 8;
    let done = 0;
    while (done < SETTLE_CHUNK_SIZE && _settleRemaining > 0) {
        if (resolveOverlaps(_settlePassCap || 10) === 0) { _settleRemaining = 0; break; }
        _settleRemaining--;
        done++;
        if (_settleRemaining > 0 && performance.now() >= deadline) break;
    }
    const passes = done;
    if (_settleRemaining > 0) {
        setTimeout(_settleChunkAsync, 50);
    } else {
        forceCooling = 0.0;
        if (root) root.targetPos.set(0, 0, 0);
        forceSimRunning = false;
        console.log('Layout settled. Overlaps:', window.__phourceDebug.overlapCount);
    }
}

function rebuildLayout() {
    if (!root) return;
    calculateDirectoryStats(root);
    calculateOrbitalLayout(root);
    // Offset branch subtrees side-by-side (no-op for single-branch mode)
    offsetBranchTrees();
    maxCommitCount = 1;
    for (const node of fileMap.values()) {
        if (node.count > maxCommitCount) maxCommitCount = node.count;
    }
    cameraNeedsAutoFit = true;
    // Do NOT set forceSimRunning=true here — that flag should only be
    // active during the post-simulation settling phase (settleCompleteLayout).
    // Setting it here causes stepOrbitalSimulation to call resolveOverlaps
    // every 30 frames DURING playback, jittering small files and potentially
    // destabilizing file positions. The 10 resolveOverlaps passes already
    // run inside calculateOrbitalLayout for the initial cleanup.
    treeDirty = false;
    createRoadLines();
}

// === Three.js object creation ===

// InstancedMesh for file spheres: batches all files into a single draw call.
// Key fix: geometry must have a 'color' vertex attribute initialized to white (1,1,1)
// so that the shader's `vColor *= color` doesn't multiply by zeros.
function initFileInstancedMesh() {
    if (fileInstancedMesh) {
        scene.remove(fileInstancedMesh);
        fileInstancedMesh.geometry.dispose();
        fileInstancedMesh.material.dispose();
        const pIndex = pickableObjects.indexOf(fileInstancedMesh);
        if (pIndex !== -1) pickableObjects.splice(pIndex, 1);
        fileInstancedMesh = null;
    }
    const geometry = new THREE.SphereGeometry(0.5, SPHERE_SEGMENTS, SPHERE_SEGMENTS / 2);
    // Add white vertex color attribute — required for vertexColors + instanceColor to work
    const colorCount = geometry.attributes.position.count;
    const colors = new Float32Array(colorCount * 3).fill(1.0);
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const material = new THREE.MeshBasicMaterial({ vertexColors: true, color: 0xffffff });
    fileInstancedMesh = new THREE.InstancedMesh(geometry, material, fileInstanceCapacity);
    fileInstancedMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // Pre-initialize instanceColor so shader compiles with USE_INSTANCING_COLOR
    fileInstancedMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(fileInstanceCapacity * 3), 3);
    fileInstancedMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    material.needsUpdate = true;
    scene.add(fileInstancedMesh);
    fileInstancedMesh.userData = { type: 'Files', nodeData: null };
    pickableObjects.push(fileInstancedMesh);
    fileInstanceCount = 0;
    fileInstanceNodes.length = 0;
}

function addFileInstance(fileNode) {
    if (!fileInstancedMesh) return;
    if (fileInstanceCount >= fileInstanceCapacity) {
        if (!fileNode._capacityWarned) {
            console.warn(`phource: file instance capacity (${fileInstanceCapacity}) exceeded at ${fileNode.fullPath} — file not rendered`);
            fileNode._capacityWarned = true;
        }
        return;
    }
    const id = fileInstanceCount++;
    fileNode.instanceId = id;
    fileInstanceNodes[id] = fileNode;
    const s = fileNode.forceSize || 10;
    // Fade-in + scale-up: start small and transparent, lerp to full size/alpha
    fileNode.currentScale = 0;
    fileNode.currentAlpha = 0;
    // Spawn from a random position near parent directory (like gource),
    // then lerp toward targetPos for the "spawning" animation effect
    if (fileNode.parentDir && fileNode.parentDir.targetPos) {
        const angle = Math.random() * Math.PI * 2;
        const spawnDist = (fileNode.parentDir.forceSize || 50) + 30;
        fileNode.currentX = fileNode.parentDir.targetPos.x + Math.cos(angle) * spawnDist;
        fileNode.currentZ = fileNode.parentDir.targetPos.z + Math.sin(angle) * spawnDist;
    } else {
        fileNode.currentX = fileNode.targetPos.x;
        fileNode.currentZ = fileNode.targetPos.z;
    }
    fileNode.fadingOut = false;
    fileNode.pendingRemoval = false;

    // Ikeda: pure white — data magnitude encoded in size, not color
    fileInstancedMesh.setColorAt(id, _whiteColor);
    fileInstancedMesh.instanceColor.needsUpdate = true;

    fileNode.mesh = fileInstancedMesh; // Reference to the InstancedMesh
    updateFileMesh(fileNode, 0);
}

function updateFileMesh(fileNode, dt) {
    if (!fileInstancedMesh || fileNode.instanceId === undefined) return;
    const id = fileNode.instanceId;
    fileNode.currentAlpha = THREE.MathUtils.lerp(fileNode.currentAlpha, fileNode.targetAlpha, 0.15);
    const targetScale = (fileNode.forceSize || 10) * fileNode.currentAlpha;
    fileNode.currentScale = THREE.MathUtils.lerp(fileNode.currentScale, targetScale, LERP_FACTOR);

    // Position: snap to target when close (prevents micro-jitter from force layout),
    // lerp when far (smooth animation during spawn/movement)
    const dx = fileNode.targetPos.x - fileNode.currentX;
    const dz = fileNode.targetPos.z - fileNode.currentZ;
    if (Math.abs(dx) > 0.5 || Math.abs(dz) > 0.5) {
        fileNode.currentX = THREE.MathUtils.lerp(fileNode.currentX, fileNode.targetPos.x, LERP_FACTOR);
        fileNode.currentZ = THREE.MathUtils.lerp(fileNode.currentZ, fileNode.targetPos.z, LERP_FACTOR);
    } else {
        fileNode.currentX = fileNode.targetPos.x;
        fileNode.currentZ = fileNode.targetPos.z;
    }
    const matrix = new THREE.Matrix4();
    matrix.makeScale(fileNode.currentScale, fileNode.currentScale, fileNode.currentScale);
    matrix.setPosition(fileNode.currentX, fileNode.currentScale / 2, fileNode.currentZ);
    fileInstancedMesh.setMatrixAt(id, matrix);
    fileInstancedMesh.instanceMatrix.needsUpdate = true;

    // Ikeda: color is static white — no per-frame color updates needed
    fileInstancedMesh.setColorAt(id, new THREE.Color(0xffffff));
    fileInstancedMesh.instanceColor.needsUpdate = true;

    if (fileNode.pendingRemoval && fileNode.currentAlpha < 0.02) {
        fileNode.instanceId = undefined;
        fileInstanceNodes[id] = null;
        // Hide by setting scale to 0
        fileInstancedMesh.setMatrixAt(id, new THREE.Matrix4());
        fileInstancedMesh.instanceMatrix.needsUpdate = true;
        // Mark for tree removal (deferred to avoid forEach mutation during updateAllMeshes walk)
        if (fileNode.parentDir) fileNode.parentDir.pendingRemovalFiles = fileNode.parentDir.pendingRemovalFiles || [];
        fileNode.parentDir.pendingRemovalFiles.push(fileNode.fullPath);
    }
}

function removeFileInstance(fileNode) {
    if (fileNode.instanceId !== undefined) {
        const id = fileNode.instanceId;
        fileInstancedMesh.setMatrixAt(id, new THREE.Matrix4());
        fileInstancedMesh.instanceMatrix.needsUpdate = true;
        fileInstanceNodes[id] = null;
    }
    fileNode.instanceId = undefined;
    fileNode.mesh = null;
}

function createDirMesh(dirNode) {
    const fadeIn = !_initialFadeComplete;
    const geometry = new THREE.SphereGeometry(0.5, SPHERE_SEGMENTS, SPHERE_SEGMENTS / 2);
    const material = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: fadeIn ? 0 : 1,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.userData = { type: 'Directory', nodeData: dirNode, depthLevel: dirNode.depth };
    scene.add(mesh);
    pickableObjects.push(mesh);
    dirNode.mesh = mesh;
    dirNode.fadeAlpha = fadeIn ? 0 : 1;
    const s = DIR_SPHERE_RADIUS;
    if (fadeIn) {
        mesh.scale.set(0, 0, 0);  // Materialize from nothing during fog-lift
    } else {
        mesh.scale.set(s, s, s);
    }
    mesh.position.set(dirNode.targetPos.x, s / 2, dirNode.targetPos.z);
}

function createGround(size) {
    const geo = new THREE.PlaneGeometry(size, size);
    const mat = new THREE.MeshBasicMaterial({ color: 0x000000 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = -0.1;
    mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
}

// === Mesh updates ===

function updateDirMesh(dirNode, dt) {
    const mesh = dirNode.mesh;
    if (!mesh) return;
    const targetScale = DIR_SPHERE_RADIUS;
    mesh.scale.x = THREE.MathUtils.lerp(mesh.scale.x, targetScale, DIR_LAYOUT_LERP);
    mesh.scale.y = THREE.MathUtils.lerp(mesh.scale.y, targetScale, DIR_LAYOUT_LERP);
    mesh.scale.z = THREE.MathUtils.lerp(mesh.scale.z, targetScale, DIR_LAYOUT_LERP);
    mesh.position.x = THREE.MathUtils.lerp(mesh.position.x, dirNode.targetPos.x, DIR_LAYOUT_LERP);
    mesh.position.z = THREE.MathUtils.lerp(mesh.position.z, dirNode.targetPos.z, DIR_LAYOUT_LERP);
    mesh.position.y = mesh.scale.y / 2;
    // Opacity controlled by fadeAlpha (initial fade) or solid 1 (normal)
    const alpha = dirNode.fadeAlpha !== undefined ? dirNode.fadeAlpha : 1;
    if (mesh.material.transparent) {
        mesh.material.opacity = alpha;
        mesh.material.needsUpdate = true;
    }
}

function updateAllMeshes(dt) {
    if (!root) return;

    function walk(node) {
        if (node.isDirectory) {
            node.childDirectories.forEach(child => {
                if (!child.mesh) createDirMesh(child);
                else updateDirMesh(child, dt);
                walk(child);
            });
            node.childFiles.forEach(f => {
                if (f.instanceId === undefined && !f.pendingRemoval) addFileInstance(f);
                if (f.mesh) updateFileMesh(f, dt);
            });
        }
    }

    root.childFiles.forEach(f => {
        if (f.instanceId === undefined && !f.pendingRemoval) addFileInstance(f);
        if (f.mesh) updateFileMesh(f, dt);
    });
    root.childDirectories.forEach(d => {
        if (!d.mesh) createDirMesh(d);
        else updateDirMesh(d, dt);
        walk(d);
    });

    // Update user mesh positions
    users.forEach(userNode => {
        if (userNode.mesh) {
            userNode.mesh.position.copy(userNode.pos);
        }
    });

    updateRoadLines();

    // Process deferred file tree removals (from updateFileMesh cleanup)
    // This runs after the forEach walk to avoid mutation during iteration
    if (root) {
        (function processRemovals(node) {
            if (node.isDirectory) {
                if (node.pendingRemovalFiles && node.pendingRemovalFiles.length > 0) {
                    for (const filepath of node.pendingRemovalFiles) {
                        removeFileFromTree(filepath);
                    }
                    node.pendingRemovalFiles = [];
                }
                node.childDirectories.forEach(child => processRemovals(child));
            }
        })(root);
    }
}

// === Road (connection line) rendering ===

// === Branch support: side-by-side tree offsetting ===
// After calculateOrbitalLayout positions branch subtrees on concentric rings,
// we offset them horizontally to place them side-by-side rather than
// angularly around the root. This gives a cleaner split-screen view.

function computeSubtreeBounds(node) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    (function walk(n) {
        if (!n || !n.targetPos) return;
        minX = Math.min(minX, n.targetPos.x);
        maxX = Math.max(maxX, n.targetPos.x);
        minZ = Math.min(minZ, n.targetPos.z);
        maxZ = Math.max(maxZ, n.targetPos.z);
        if (n.isDirectory) {
            n.childFiles.forEach(walk);
            n.childDirectories.forEach(walk);
        }
    })(node);
    return { minX, maxX, minZ, maxZ };
}

function offsetSubtreePositions(node, dx, dy, dz) {
    if (!node || !node.targetPos) return;
    node.targetPos.x += dx;
    node.targetPos.y += dy;
    node.targetPos.z += dz;
    if (node.isDirectory) {
        node.childFiles.forEach(n => offsetSubtreePositions(n, dx, dy, dz));
        node.childDirectories.forEach(n => offsetSubtreePositions(n, dx, dy, dz));
    }
}

function offsetBranchTrees() {
    if (!root || !root.childDirectories) return;

    // Only offset directories that correspond to actual non-primary branch names
    // from the loaded logs. The primary branch has no prefix directory.
    const branchNames = loadedBranches.filter(b => b !== (primaryBranch || 'main'));
    const branchDirs = root.childDirectories.filter(d => d.name && branchNames.includes(d.name));
    if (branchNames.length === 0) return; // No secondary branches

    // Sort: main first if present, then alphabetical
    branchDirs.sort((a, b) => {
        if (a.name === 'main') return -1;
        if (b.name === 'main') return 1;
        return a.name.localeCompare(b.name);
    });

    const PADDING = 600;
    let currentX = 0;

    branchDirs.forEach(dir => {
        const bounds = computeSubtreeBounds(dir);
        const width = bounds.maxX - bounds.minX;
        const depth = bounds.maxZ - bounds.minZ;
        const centerX = (bounds.minX + bounds.maxX) / 2;
        const centerZ = (bounds.minZ + bounds.maxZ) / 2;

        // Center this subtree on the current slot
        const targetCenterX = currentX + width / 2;
        const offsetX = targetCenterX - centerX;
        const offsetZ = -centerZ; // Center on z=0

        offsetSubtreePositions(dir, offsetX, 0, offsetZ);

        currentX = targetCenterX + width / 2 + PADDING;
    });
}

function createRoadLines() {
    // Dispose existing lines
    roadLines.forEach(line => {
        if (line.geometry) line.geometry.dispose();
        if (line.material) line.material.dispose();
        scene.remove(line);
    });
    roadLines = [];

    if (!root || !scene) return;

    function walk(node) {
        if (!node.isDirectory) return;
        node.childDirectories.forEach(child => {
            if (!child.targetPos) return;
            const startY = DIR_SPHERE_RADIUS / 2 + 0.5;
            const endY = DIR_SPHERE_RADIUS / 2 + 0.5;
            const geometry = new THREE.BufferGeometry().setFromPoints([
                new THREE.Vector3(node.targetPos.x, startY, node.targetPos.z),
                new THREE.Vector3(child.targetPos.x, endY, child.targetPos.z),
            ]);
            const material = new THREE.LineBasicMaterial({
                color: ROAD_COLOR,
                transparent: true,
                opacity: _initialFadeComplete ? ROAD_OPACITY : 0,
                depthWrite: false,
                toneMapped: false,
            });
            const line = new THREE.Line(geometry, material);
            line.userData = { parent: node, child: child };
            scene.add(line);
            roadLines.push(line);
            walk(child);
        });
    }

    walk(root);
}

function updateRoadLines() {
    if (roadLines.length === 0) return;
    for (const line of roadLines) {
        const parent = line.userData.parent;
        const child = line.userData.child;
        if (!parent || !child || !parent.targetPos || !child.targetPos) continue;
        const positions = line.geometry.attributes.position.array;
        positions[0] = parent.targetPos.x;
        positions[1] = DIR_SPHERE_RADIUS / 2 + 0.5;
        positions[2] = parent.targetPos.z;
        positions[3] = child.targetPos.x;
        positions[4] = DIR_SPHERE_RADIUS / 2 + 0.5;
        positions[5] = child.targetPos.z;
        line.geometry.attributes.position.needsUpdate = true;
    }
}

// === User management ===

// Action type colours: distinguish add/mod/modify actions visually
const ACTION_COLOURS = {
    A: new THREE.Color(0x4488ff),  // Added   — blue (new growth)
    M: new THREE.Color(0xaa44ff),  // Modified — purple (change)
    D: new THREE.Color(0xff4444),  // Deleted  — red (removal)
};

function createUser(name) {
    const r = 600 * GLOBAL_SCALE;

    // Black face fill — solid tetrahedron (depthWrite true so beams can't
    // show through; polygonOffset prevents z-fight with edges overlay;
    // transparent kept for fade-in/out opacity animation)
    const fillGeo = new THREE.TetrahedronGeometry(r, 0);
    const fillMat = new THREE.MeshBasicMaterial({
        color: 0x000000,
        transparent: true, opacity: 1, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    });
    fillMat.depthWrite = true;
    const mesh = new THREE.Mesh(fillGeo, fillMat);
    mesh.userData = { type: 'User', userName: name };
    mesh.renderOrder = 1;
    scene.add(mesh);

    // White wireframe edges — slightly scaled outward so edges sit on the
    // silhouette and are always visible as wireframe lines
    const edgesGeo = new THREE.EdgesGeometry(fillGeo);
    const edgesMat = new THREE.LineBasicMaterial({
        color: 0xffffff,
        transparent: true, opacity: 1,
    });
    edgesMat.depthWrite = false;
    const edgesLines = new THREE.LineSegments(edgesGeo, edgesMat);
    edgesLines.renderOrder = 1;
    mesh.add(edgesLines); // Child follows parent position/rotation

    const userNode = {
        name, mesh,
        pos: new THREE.Vector3(0, USER_HEIGHT, 0),
        vel: new THREE.Vector3(0, 0, 0),
        targetPos: new THREE.Vector3(0, USER_HEIGHT, 0),
        idleAngle: Math.random() * Math.PI * 2,
        actions: [], lastActionTime: simTime,
        currentAlpha: 1, targetAlpha: 1, fadingOut: false,
        edgesLines,
    };
    users.set(name, userNode);
    return userNode;
}

function getOrCreateUser(name) {
    let user = users.get(name);
    if (!user) user = createUser(name);
    return user;
}

function updateUserAvatars(dt) {
    const now = simTime;
    const dtClamped = Math.min(dt, 0.1);
    users.forEach((userNode, name) => {
        const mesh = userNode.mesh;
        if (!mesh) return;

        const idleTime = now - userNode.lastActionTime;
        if (userNode.actions.length === 0 && idleTime > USER_IDLE_TIME && !userNode.fadingOut) {
            userNode.targetAlpha = 0;
            userNode.fadingOut = true;
        }

        userNode.currentAlpha = THREE.MathUtils.lerp(userNode.currentAlpha, userNode.targetAlpha, 0.1);
        mesh.material.opacity = userNode.currentAlpha * focusDimFactor(name);
        mesh.material.needsUpdate = true;
        if (userNode.edgesLines && userNode.edgesLines.material) {
            userNode.edgesLines.material.opacity = userNode.currentAlpha * focusDimFactor(name);
            userNode.edgesLines.material.needsUpdate = true;
        }

        // Determine target position — smooth, flowing movement toward
        // the most recently touched files, not a binary jump to batch centroid.
        let targetX = 0, targetZ = 0, targetY = USER_HEIGHT;
        let hasTarget = false;

        if (userNode.actions.length > 0) {
            // Use the most recent files (up to MAX_BATCH_FILES) to drive the
            // target — this makes the committor migrate toward where it's
            // actively working, not the center of mass of a huge batch.
            const MAX_BATCH_FILES = 15;
            const recentFiles = userNode.actions.slice(-MAX_BATCH_FILES);
            let sumX = 0, sumY = 0, sumZ = 0;
            let count = 0;
            for (const action of recentFiles) {
                const fileNode = action.fileNode;
                if (fileNode && fileNode.targetPos) {
                    const fileHeight = fileNode.buildingHeight || 0;
                    sumX += fileNode.targetPos.x;
                    sumY += USER_HEIGHT + fileHeight;
                    sumZ += fileNode.targetPos.z;
                    count++;
                }
            }
            if (count > 0) {
                // Smoothly interpolate target toward new file positions —
                // prevents instant direction changes when a new batch arrives.
                const fileAvgX = sumX / count;
                const fileAvgY = sumY / count;
                const fileAvgZ = sumZ / count;
                const lerpT = THREE.MathUtils.lerp(0, 1, 0.05);  // 5% per frame
                targetX = THREE.MathUtils.lerp(userNode.targetPos.x, fileAvgX, lerpT);
                targetY = THREE.MathUtils.lerp(userNode.targetPos.y, fileAvgY, lerpT);
                targetZ = THREE.MathUtils.lerp(userNode.targetPos.z, fileAvgZ, lerpT);
                hasTarget = true;
            }
        }

        if (hasTarget) {
            // Smooth acceleration/deceleration: accelerate toward target,
            // apply damping for natural momentum and easing.
            const dx = targetX - userNode.pos.x;
            const dy = targetY - userNode.pos.y;
            const dz = targetZ - userNode.pos.z;
            const distSq = dx * dx + dy * dy + dz * dz;
            const dist = Math.sqrt(distSq);

            // Accelerate toward target (proportional to distance, capped)
            const accelFactor = Math.min(1.0, dist / 200.0);  // Start easing at 200 units
            const accelScale = USER_ACCEL * accelFactor;
            userNode.vel.x += (dx / Math.max(dist, 0.01)) * accelScale * dtClamped;
            userNode.vel.y += (dy / Math.max(dist, 0.01)) * accelScale * dtClamped;
            userNode.vel.z += (dz / Math.max(dist, 0.01)) * accelScale * dtClamped;

            // Pop actions that are "reached" — pop the most recent action
            // whose file is within 30 units of the user's position.
            // This creates natural sequential movement through the batch.
            const reachDist = 30.0;
            for (let i = userNode.actions.length - 1; i >= 0; i--) {
                const action = userNode.actions[i];
                const fn = action.fileNode;
                if (fn && fn.targetPos) {
                    const fdx = fn.targetPos.x - userNode.pos.x;
                    const fdz = fn.targetPos.z - userNode.pos.z;
                    if (Math.sqrt(fdx * fdx + fdz * fdz) < reachDist) {
                        userNode.actions.splice(i, 1);
                    }
                }
            }
        } else {
            // Idle drift: gentle random walk to keep the committor looking alive
            userNode.idleAngle += (Math.random() - 0.5) * 0.3;
            const driftSpeed = USER_IDLE_DRIFT * (0.5 + 0.5 * Math.sin(now * 0.7 + userNode.idleAngle));
            userNode.vel.x += Math.cos(userNode.idleAngle) * driftSpeed * dtClamped;
            userNode.vel.z += Math.sin(userNode.idleAngle) * driftSpeed * dtClamped;
            // Gentle Y bobbing during idle
            userNode.vel.y += Math.sin(now * 1.3 + userNode.idleAngle) * 5.0 * dtClamped;
        }

        // Cap velocity at max speed
        const speedSq = userNode.vel.x * userNode.vel.x + userNode.vel.y * userNode.vel.y + userNode.vel.z * userNode.vel.z;
        const maxSpeedSq = USER_MAX_SPEED * USER_MAX_SPEED;
        if (speedSq > maxSpeedSq) {
            const scale = USER_MAX_SPEED / Math.sqrt(speedSq);
            userNode.vel.x *= scale;
            userNode.vel.y *= scale;
            userNode.vel.z *= scale;
        }

        // Apply velocity damping (air resistance) for natural momentum
        userNode.vel.x *= USER_DAMPING;
        userNode.vel.y *= USER_DAMPING;
        userNode.vel.z *= USER_DAMPING;

        // Update position
        userNode.pos.x += userNode.vel.x * dtClamped;
        userNode.pos.y += userNode.vel.y * dtClamped;
        userNode.pos.z += userNode.vel.z * dtClamped;

        // Constrain Y to reasonable range
        userNode.pos.y = Math.max(USER_HEIGHT * 0.3, Math.min(userNode.pos.y, USER_HEIGHT * 4));

        // Update targetPos for smooth target interpolation
        userNode.targetPos.copy(userNode.pos);

        // Slow tumble for the wireframe tetrahedron
        mesh.rotation.x += USER_TUMBLE_SPEED * dtClamped;
        mesh.rotation.y += USER_TUMBLE_SPEED * 0.7 * dtClamped;

        mesh.position.copy(userNode.pos);

        if (userNode.fadingOut && userNode.currentAlpha < 0.02) {
            scene.remove(mesh);
            mesh.geometry.dispose();
            mesh.material.dispose();
            if (userNode.edgesLines) {
                userNode.edgesLines.geometry.dispose();
                userNode.edgesLines.material.dispose();
            }
            users.delete(name);
        }
    });
}

// === Beam actions ===

function acquireBeamVisual(colour) {
    let entry = beamPool.pop();
    if (!entry) {
        if (!_beamGlowGeo) _beamGlowGeo = new THREE.SphereGeometry(3, 8, 6);
        const positions = new Float32Array(BEAM_POINTS_CAP * 3);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
        geometry.setDrawRange(0, 0);
        const material = new THREE.LineBasicMaterial({
            color: colour, transparent: true, opacity: 0, linewidth: BEAM_LINE_WIDTH,
            blending: THREE.AdditiveBlending,  // Glow/emission effect on black background
        });
        material.depthWrite = false;
        const beam = new THREE.Line(geometry, material);
        beam.renderOrder = 0;  // Behind committor (renderOrder=1)
        beam.frustumCulled = false;  // positions rewritten per frame; no stale bounds culling
        scene.add(beam);

        // Glow sphere at file endpoint: emissive, additive for "impact" effect.
        // Geometry is shared across the pool; only the material is per-beam.
        const glowMaterial = new THREE.MeshBasicMaterial({
            color: colour, transparent: true, opacity: 0,
            blending: THREE.AdditiveBlending, depthWrite: false,
        });
        const glowSphere = new THREE.Mesh(_beamGlowGeo, glowMaterial);
        glowSphere.renderOrder = 2;
        glowSphere.frustumCulled = false;
        scene.add(glowSphere);
        entry = { beam, glowSphere };
        beamPoolCreated++;
    }
    entry.beam.material.color.copy(colour);
    entry.glowSphere.material.color.copy(colour);
    entry.beam.material.opacity = 0;
    entry.glowSphere.material.opacity = 0;
    entry.beam.visible = true;
    entry.glowSphere.visible = true;
    return entry;
}

function releaseBeamVisual(ba) {
    if (!ba || !ba.beam || !ba.glowSphere) return;
    ba.beam.visible = false;
    ba.glowSphere.visible = false;
    beamPool.push({ beam: ba.beam, glowSphere: ba.glowSphere });
}

function createBeamAction(userNode, fileNode, actionType) {
    if (beamActions.length >= MAX_ACTIVE_BEAMS) {
        beamPoolSkipped++;
        return;
    }
    const colour = ACTION_COLOURS[actionType] || new THREE.Color(0xffffff);
    const { beam, glowSphere } = acquireBeamVisual(colour);

    // Store directory node references (not positions) so the beam path updates
    // dynamically each frame as the orbital layout settles.
    // Trace from file's parent up to root: root → dir1 → dir2 → ... → file
    let pathNodes = null;
    if (BEAM_FOLLOW_TREE && fileNode.parentDir) {
        pathNodes = [];
        let dir = fileNode.parentDir;
        while (dir && dir !== root) {
            pathNodes.unshift(dir);
            dir = dir.parentDir;
        }
        // Only use tree path if there are intermediate directories
        if (pathNodes.length === 0) pathNodes = null;
    }

    // Compute lateral offset perpendicular to beam direction so overlapping
    // beams on the same tree path don't blend into a white blob.
    // Group by file path so all beams to the same file get distinct offsets.
    // Hash the file path to determine offset direction (stable, frame-independent).
    const offsetKey = fileNode.fullPath || fileNode.name;
    const offsetIdx = (_beamOffsetMap.get(offsetKey) || 0);
    _beamOffsetMap.set(offsetKey, offsetIdx + 1);
    // Hash file path for base offset direction (stable, frame-independent).
    let hash = 0;
    for (let hi = 0; hi < offsetKey.length; hi++) {
        hash = ((hash << 5) - hash + offsetKey.charCodeAt(hi)) | 0;
    }
    const baseAngle = (hash / 0x10000000) * Math.PI * 2;
    // Cycle through 12 distinct directions (30° apart) + expanding rings
    // Base magnitude 4 ensures rounded offsets are unique across all 12 directions
    // (at mag=2, adjacent angles near quadrant boundaries rounded to same value).
    // Ring 0: 12 dirs at radius 4, Ring 1: 12 dirs at 6.5, Ring 2: 12 dirs at 9, etc.
    const dirFromIdx = offsetIdx % 12;
    const ringIdx = Math.floor(offsetIdx / 12);
    const offsetAngle = baseAngle + (dirFromIdx * Math.PI / 6);
    const mag = 4 + ringIdx * 2.5;
    const beamOffset = new THREE.Vector3(
        Math.cos(offsetAngle) * mag,
        0,
        Math.sin(offsetAngle) * mag
    );

    beamActions.push({
        user: userNode, file: fileNode, beam, glowSphere,
        progress: 0, duration: BEAM_DURATION, actionType,
        pathNodes: pathNodes, beamOffset: beamOffset,
    });
}

function updateBeamActions(dt) {
    const roadY = DIR_SPHERE_RADIUS / 2 + 0.5;
    const propThreshold = BEAM_PROPAGATION_TIME;  // 15% of progress for fast appear
    for (let i = beamActions.length - 1; i >= 0; i--) {
        const ba = beamActions[i];
        ba.progress += dt / ba.duration;
        if (ba.progress >= 1.0) {
            releaseBeamVisual(ba);
            beamActions.splice(i, 1);
            continue;
        }

        // Build beam path into reused scratch points (no per-frame allocation),
        // then write into the pooled line's preallocated position buffer.
        let nPts = 0;
        if (ba.pathNodes) {
            // Tree-following beam: rebuild path each frame from node references
            // so it tracks layout updates as the tree settles into position
            _beamScratchPts[nPts++].set(0, roadY, 0);  // root at road level
            for (const d of ba.pathNodes) {
                if (d.targetPos && nPts < BEAM_POINTS_CAP - 1) {
                    _beamScratchPts[nPts++].set(d.targetPos.x, roadY, d.targetPos.z);
                }
            }
            const fileHeight = Math.max(ba.file.buildingHeight || 0, 0.1);
            _beamScratchPts[nPts++].set(
                ba.file.targetPos.x,
                fileHeight / 2,
                ba.file.targetPos.z
            );
            // Fast propagation: beam grows along tree path quickly then stays full
            if (ba.progress < propThreshold && nPts > 1) {
                const propT = ba.progress / propThreshold;
                nPts = Math.min(nPts, Math.floor(propT * (nPts - 1)) + 2);
            }
        } else {
            // Direct beam fallback (root-level files or BEAM_FOLLOW_TREE=false)
            _beamScratchPts[0].set(ba.user.pos.x, ba.user.pos.y, ba.user.pos.z);
            _beamScratchPts[1].set(
                ba.file.targetPos.x,
                Math.max(ba.file.buildingHeight, 0.1) / 2,
                ba.file.targetPos.z
            );
            nPts = 2;
        }

        // Apply lateral offset to separate overlapping beams on the same path
        if (ba.beamOffset && (ba.beamOffset.x !== 0 || ba.beamOffset.z !== 0)) {
            for (let j = 0; j < nPts; j++) {
                _beamScratchPts[j].x += ba.beamOffset.x;
                _beamScratchPts[j].z += ba.beamOffset.z;
            }
        }

        const posAttr = ba.beam.geometry.getAttribute('position');
        for (let j = 0; j < nPts; j++) {
            posAttr.setXYZ(j, _beamScratchPts[j].x, _beamScratchPts[j].y, _beamScratchPts[j].z);
        }
        ba.beam.geometry.setDrawRange(0, nPts);
        posAttr.needsUpdate = true;

        // Fast fade-in during propagation, slow fade-out after
        let opacity;
        if (ba.progress < propThreshold) {
            opacity = BEAM_OPACITY * (ba.progress / propThreshold);
        } else {
            const fadeT = (ba.progress - propThreshold) / (1 - propThreshold);
            opacity = BEAM_OPACITY * (1 - fadeT);
        }
        ba.beam.material.opacity = opacity * focusDimFactor(ba.user ? ba.user.name : '');
        ba.beam.material.needsUpdate = true;

        // Update glow sphere at file endpoint (offset to match beam)
        if (ba.glowSphere) {
            const fileHeight = Math.max(ba.file.buildingHeight || 0, 0.1);
            let gx = ba.file.targetPos.x;
            let gz = ba.file.targetPos.z;
            if (ba.beamOffset && (ba.beamOffset.x !== 0 || ba.beamOffset.z !== 0)) {
                gx += ba.beamOffset.x;
                gz += ba.beamOffset.z;
            }
            ba.glowSphere.position.set(gx, fileHeight / 2, gz);
            // Pulse glow sphere during propagation, then fade
            let glowScale = 1;
            if (ba.progress < propThreshold) {
                glowScale = 0.5 + 0.5 * (ba.progress / propThreshold);
            }
            ba.glowSphere.scale.set(glowScale, glowScale, glowScale);
            ba.glowSphere.material.opacity = opacity * 0.8 * focusDimFactor(ba.user ? ba.user.name : '');
            ba.glowSphere.material.needsUpdate = true;
        }
    }
}

// === Log parsing ===

function registerEntries(rawEntries, branchName) {
    rawEntries.forEach(e => {
        // Use branch field from the entry itself; fall back to branchName param
        if (!e.branch) e.branch = branchName;
    });
    rawEntries.sort((a, b) => a.timestamp - b.timestamp);
    logEntries.push(...rawEntries);
    // Track unique branch names for branch-aware layout
    rawEntries.forEach(e => {
        if (!loadedBranches.includes(e.branch)) loadedBranches.push(e.branch);
    });
    // First log loaded becomes the primary (unprefixed) branch
    if (rawEntries.length > 0 && primaryBranch === null) {
        primaryBranch = rawEntries[0].branch;
    }
    console.log(`phource: loaded ${logEntries.length} log entries (branch=${branchName})`);
    return rawEntries;
}

async function loadLog(url, branchName = 'main') {
    loadingElement.textContent = 'Loading log...';
    loadingElement.style.display = 'block';
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to load log: ${response.status}`);
    const text = await response.text();
    return registerEntries(parseLogText(text), branchName);
}

// Size the file InstancedMesh from the loaded log: every distinct
// branch-prefixed path ever seen may need an instance slot (instances are
// never recycled), so capacity = distinct paths + slack, floor 3000.
function computeInstanceCapacity() {
    const distinct = new Set();
    for (const e of logEntries) {
        const branch = e.branch || primaryBranch || 'main';
        distinct.add(branch !== (primaryBranch || 'main') ? branch + '/' + e.filepath : e.filepath);
    }
    return Math.max(FILE_INSTANCES_CAPACITY_MIN, distinct.size + 64);
}

function computeMaxDirDepthRemaining() {
    _maxDirDepthRemaining = new Array(logEntries.length + 1).fill(0);
    for (let i = logEntries.length - 1; i >= 0; i--) {
        const parts = logEntries[i].filepath.split('/');
        const dirDepth = parts.length - 1;
        _maxDirDepthRemaining[i] = Math.max(_maxDirDepthRemaining[i + 1], dirDepth);
    }
}

// Immediately remove files marked pendingRemoval/fadingOut (scrub + init paths)
function removeDeletedFilesFromTree(node) {
    if (!node || !node.isDirectory) return;
    const toRemove = [];
    node.childFiles.forEach(f => {
        if (f.pendingRemoval || f.fadingOut) toRemove.push(f.fullPath);
    });
    toRemove.forEach(fp => removeFileFromTree(fp));
    node.childDirectories.forEach(removeDeletedFilesFromTree);
}

// === Total LOC history chart ===
// "Total LOC" = sum of loc over files live at that point in the replay:
// A/M set a file's loc (M of an unknown file adds it, mirroring processCommit),
// D removes it. Paths use the same branch-prefix rule as processCommit so
// same-named files on different branches are counted separately.

function buildLocSeries() {
    const data = buildLocSeriesData(logEntries, primaryBranch);
    locSeries = data.series;
    locTotalByEntry = data.byEntry;
    locSeriesMax = data.max;
    _locChartLastDrawnIndex = -1;
}

function currentTotalLoc() {
    if (commitIndex <= 0 || locTotalByEntry.length === 0) return 0;
    return locTotalByEntry[Math.min(commitIndex - 1, locTotalByEntry.length - 1)] || 0;
}

function drawLocChart() {
    if (!locChartCanvas) {
        locChartCanvas = document.getElementById('loc-chart');
        if (!locChartCanvas) return;
        locChartCtx = locChartCanvas.getContext('2d');
    }
    if (!locChartCtx) return;
    if (commitIndex === _locChartLastDrawnIndex && locChartCanvas.width > 0) return;

    const cssW = locChartCanvas.clientWidth || 264;
    const cssH = locChartCanvas.clientHeight || 104;
    const dpr = window.devicePixelRatio || 1;
    if (locChartCanvas.width !== Math.round(cssW * dpr) || locChartCanvas.height !== Math.round(cssH * dpr)) {
        locChartCanvas.width = Math.round(cssW * dpr);
        locChartCanvas.height = Math.round(cssH * dpr);
    }
    const ctx = locChartCtx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    drawLocChartTo(ctx, {
        cssW, cssH,
        series: locSeries,
        maxLoc: locSeriesMax,
        minTs: minTimestamp,
        maxTs: maxTimestamp,
        currentTotal: currentTotalLoc(),
        cursorTs: (commitIndex > 0 && commitIndex <= logEntries.length)
            ? logEntries[commitIndex - 1].timestamp
            : minTimestamp,
        hasCursor: commitIndex > 0,
        hover: locHover,
    });
    _locChartLastDrawnIndex = commitIndex;
}


// === Simulation ===

function processCommit(entry) {
    const userNode = getOrCreateUser(entry.username);
    userNode.lastActionTime = simTime;
    userNode.targetAlpha = 1;
    userNode.fadingOut = false;

    // Prefix filepath with branch name so non-primary branches get separate trees
    // under their own top-level directories (e.g., "feature-branch/src/file.js")
    // The primary branch (first loaded) has no prefix — its files live at root.
    const branch = entry.branch || primaryBranch || 'main';
    const filePath = branch !== (primaryBranch || 'main') ? branch + '/' + entry.filepath : entry.filepath;

    let fileNode = null;
    if (entry.action === 'A') {
        fileNode = addFileToTree(filePath, entry.loc, entry.count, entry.colour, 'A');
    } else if (entry.action === 'M') {
        fileNode = fileMap.get(filePath);
        if (fileNode) {
            fileNode.loc = entry.loc;
            fileNode.count = entry.count;
            fileNode.colourHex = entry.colour || '';
            fileNode.actionType = 'M';
            // Re-activate file that was previously deleted
            fileNode.targetAlpha = 1;
            fileNode.fadingOut = false;
            fileNode.pendingRemoval = false;
            const dims = calculateFileDimensions(entry.loc, entry.count);
            fileNode.buildingWidth = dims.width;
            fileNode.buildingDepth = dims.depth;
            fileNode.buildingHeight = dims.height;
            fileNode.forceSize = Math.min(Math.max(Math.max(dims.width, dims.depth), 10), 100);
            // No treeDirty — forceSize updated directly, simulation handles it
        } else {
            fileNode = addFileToTree(filePath, entry.loc, entry.count, entry.colour, 'M');
        }
    } else if (entry.action === 'D') {
        fileNode = fileMap.get(filePath);
        if (fileNode) {
            if (!isScrubbing) createBeamAction(userNode, fileNode, 'D');
            fileNode.targetAlpha = 0;
            fileNode.fadingOut = true;
            fileNode.pendingRemoval = true;
            // Do NOT call removeFileFromTree here — keeping the file in
            // childFiles lets updateFileMesh fade out the instance properly.
            // cleanupTreeRemoveFile handles tree removal after fade-out.
        }
    }

    if (fileNode && entry.action !== 'D') {
        if (!isScrubbing) {
            userNode.actions.push({ fileNode, actionType: entry.action, batchTs: entry.timestamp });
            createBeamAction(userNode, fileNode, entry.action);
        }
    }
    userNode.lastActionTime = simTime;
}

function updateSimulation(dt) {
    if (!simStarted || !logEntries.length) return;

    _timeSinceLastCommit += dt;

    if (commitIndex < logEntries.length && _timeSinceLastCommit >= SECONDS_PER_COMMIT / playbackSpeed) {
        // Process all commits at the current timestamp (batch). With day
        // batching on, process the whole UTC day containing the next commit.
        const currentTs = logEntries[commitIndex].timestamp;
        const batchLimit = batchByDay
            ? (Math.floor(currentTs / 86400) + 1) * 86400 - 1
            : currentTs + 1;
        let lastTs = currentTs;
        while (commitIndex < logEntries.length &&
               logEntries[commitIndex].timestamp <= batchLimit) {
            lastTs = logEntries[commitIndex].timestamp;
            processCommit(logEntries[commitIndex]);
            commitIndex++;
        }
        simTime = batchByDay ? lastTs : currentTs;
        _timeSinceLastCommit = 0;
        drawLocChart();

        if (treeDirty) {
            rebuildLayout();
            cameraNeedsAutoFit = true;
        }

        // Predictive camera zoom: look ahead at upcoming commits
        predictCameraZoom();
    }

    // Stop simulation when all commits are processed
    if (commitIndex >= logEntries.length && !simPaused) {
        simPaused = true;
        updatePlayPauseButton();
        // Force-remove any files still in deferred-removal state (pending
        // fade-out) so the constellation is fully pruned BEFORE settling.
        // Without this, settleCompleteLayout runs on a tree that still
        // contains files being deleted and their empty parent directories.
        forceProcessPendingRemovals();
        // Rebuild layout after pruning so orbital positions and road lines
        // reflect the final tree structure before physics settling
        if (treeDirty) rebuildLayout();
        // Once all commits are processed, run thorough async physics settling
        // to find the natural tree shape (chunked to keep animation responsive)
        settleCompleteLayout();
    }

    if (treeDirty) {
        rebuildLayout();
        cameraNeedsAutoFit = true;
    }

    // Recalculate heat colors for all files
    for (const fileNode of fileMap.values()) {
        if (!fileNode.pendingRemoval) {
            fileNode.heat = fileNode.count / Math.max(maxCommitCount, 1);
        }
    }

    if (commitIndex > 0 && dateElement) {
        dateElement.textContent = formatDate(simTime);
    }
}

// === Interaction ===

function onMouseMove(event) {
    if (!mouse || !tooltipElement) return;
    mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
    mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
    tooltipElement.style.left = (event.clientX + 15) + 'px';
    tooltipElement.style.top = (event.clientY + 15) + 'px';
    updateTooltip();
}

function updateTooltip() {
    if (!raycaster || !mouse || !camera || !tooltipElement) return;
    raycaster.setFromCamera(mouse, camera);
    const intersects = raycaster.intersectObjects(pickableObjects, false);
    let nodeData = null;
    let type = null;
    // Try direct raycast hit — skip invisible InstancedMesh instances
    for (let i = 0; i < intersects.length; i++) {
        const hit = intersects[i];
        if (hit.instanceId !== undefined) {
            if (fileInstanceNodes[hit.instanceId]) {
                nodeData = fileInstanceNodes[hit.instanceId];
                type = 'File';
                break;
            }
        } else if (hit.object && hit.object.userData && hit.object.userData.nodeData) {
            nodeData = hit.object.userData.nodeData;
            type = hit.object.userData.type;
            break;
        }
    }
    // Fallback: proximity check for directory spheres (too small to reliably raycast at distance)
    // Always run this — the raycast may hit an occluding file instance or miss the tiny sphere entirely
    const PROXIMITY_PIXELS = 30; // forgiveness zone: 30px radius regardless of screen size
    let closest = null;
    let closestDist = Infinity;
    for (let i = 0; i < pickableObjects.length; i++) {
        const obj = pickableObjects[i];
        if (obj.userData && obj.userData.type === 'Directory' && obj.userData.nodeData) {
            const pos = new THREE.Vector3();
            obj.getWorldPosition(pos);
            const ndc = pos.clone().project(camera);
            const screenX = ((ndc.x + 1) / 2) * window.innerWidth;
            const screenY = ((-ndc.y + 1) / 2) * window.innerHeight;
            const mouseScreenX = ((mouse.x + 1) / 2) * window.innerWidth;
            const mouseScreenY = ((-mouse.y + 1) / 2) * window.innerHeight;
            const dist = Math.sqrt(
                Math.pow(screenX - mouseScreenX, 2) + Math.pow(screenY - mouseScreenY, 2)
            );
            if (dist < PROXIMITY_PIXELS && dist < closestDist) {
                closestDist = dist;
                closest = obj;
            }
        }
    }
    // Prefer directory hit if mouse is very close (within 10px — likely directly over the sphere)
    if (closest && closestDist < 10) {
        nodeData = closest.userData.nodeData;
        type = 'Directory';
    } else if (closest && !nodeData) {
        // Only use proximity directory if raycast found nothing
        nodeData = closest.userData.nodeData;
        type = 'Directory';
    }
    if (nodeData !== intersectedObject) {
        intersectedObject = nodeData;
        const data = nodeData;
        if (data) {
            const fullPath = data.fullPath || data.name || 'N/A';
            let html = `<strong>${data.name || 'Unnamed'}</strong><ul>`;
            html += `<li>${fullPath === '(root)' ? '/ (Project Root)' : fullPath}</li>`;
            if (type === 'File') {
                html += `<li>${data.loc} lines of code</li>`;
                html += `<li>${data.count} commits</li>`;
                html += `<li>Heat: ${(data.heat || 0).toFixed(2)}</li>`;
            }
            if (type === 'Directory') {
                html += `<li>${data.loc} total LOC</li>`;
                html += `<li>${data.count} total commits</li>`;
            }
            html += `</ul>`;
            tooltipElement.style.display = 'block';
            tooltipElement.innerHTML = html;
        } else {
            tooltipElement.style.display = 'none';
            intersectedObject = null;
        }
    }
}

function onWindowResize() {
    if (!camera || !renderer) return;
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    _locChartLastDrawnIndex = -1;
    drawLocChart();
}

// === Initialization ===

function setupScene() {
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    // Ikeda aesthetic: no fog — crisp mathematical precision in a pure void

    const aspect = window.innerWidth / window.innerHeight;
    camera = new THREE.PerspectiveCamera(75, aspect, 5, 500000);

    const canvas = document.getElementById('canvas');
    renderer = new THREE.WebGLRenderer({ antialias: true, canvas, logarithmicDepthBuffer: true });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.shadowMap.enabled = false;

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.05;
    controls.minDistance = 10;
    controls.maxDistance = 500000;
    controls.maxPolarAngle = Math.PI;

    // Remap mouse controls: LEFT=pan, MIDDLE=pan, RIGHT=orbit
    // (was: LEFT=orbit, RIGHT=pan, MIDDLE=pand)
    controls.mouseButtons = {
        LEFT: THREE.MOUSE.PAN,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.ROTATE,
    };
    // Prevent browser context menu on right-click (now used for orbit)
    renderer.domElement.addEventListener('contextmenu', function(e) {
        e.preventDefault();
    });

    // Track user interaction to avoid overriding manual camera adjustments
    ['pointerdown', 'wheel', 'touchstart'].forEach(evt => {
        renderer.domElement.addEventListener(evt, () => {
            lastUserInteraction = performance.now();
        });
    });

    // Ikeda aesthetic: no lighting — pure data forms in void

    raycaster = new THREE.Raycaster();
    mouse = new THREE.Vector2(-1000, -1000);
    tooltipElement = document.getElementById('tooltip');
    loadingElement = document.getElementById('loading-message');
    if (!loadingElement) {
        loadingElement = document.createElement('div');
        loadingElement.id = 'loading-message';
        loadingElement.style.position = 'absolute';
        loadingElement.style.top = '50%'; loadingElement.style.left = '50%';
        loadingElement.style.transform = 'translate(-50%, -50%)';
        loadingElement.style.color = 'white';
        loadingElement.style.fontFamily = 'Arial, sans-serif';
        loadingElement.style.fontSize = '20px';
        document.body.appendChild(loadingElement);
    }
    loadingElement.style.display = 'block';
    dateElement = document.getElementById('date-display');

    // === Scrubber setup ===
    scrubberElement = document.getElementById('time-scrubber');
    scrubberDateElement = document.getElementById('scrubber-date');
    const scrubberContainer = document.getElementById('scrubber-container');

    if (scrubberElement) {
        let lastScrubTime = 0;
        scrubberElement.addEventListener('input', function() {
            const now = Date.now();
            if (now - lastScrubTime < 200) return;
            lastScrubTime = now;
            const value = parseInt(scrubberElement.value, 10);
            const fraction = value / 1000;
            const targetTime = minTimestamp + (maxTimestamp - minTimestamp) * fraction;
            isScrubbing = true;
            resetToTime(targetTime);
            if (scrubberDateElement) {
                scrubberDateElement.textContent = formatDate(targetTime);
            }
        });

        scrubberElement.addEventListener('change', function() {
            // Always process the final position on release
            const value = parseInt(scrubberElement.value, 10);
            const fraction = value / 1000;
            const targetTime = minTimestamp + (maxTimestamp - minTimestamp) * fraction;
            resetToTime(targetTime);
            if (scrubberDateElement) {
                scrubberDateElement.textContent = formatDate(targetTime);
            }
            isScrubbing = false;
            simPaused = true;
            updatePlayPauseButton();
        });

        // Play/pause button
        const playPauseBtn = document.getElementById('play-pause-btn');
        if (playPauseBtn) {
            playPauseBtn.addEventListener('click', function() {
                simPaused = !simPaused;
                if (!simPaused && commitIndex >= logEntries.length) {
                    simTime = minTimestamp;
                    commitIndex = 0;
                    resetToTime(minTimestamp);
                }
                updatePlayPauseButton();
                writeUrlState();
            });
        }

        // Show scrubber on mouse hover near bottom of screen
        let scrubberHoverTimer = null;
        const canvasParent = renderer.domElement.parentElement;
        if (canvasParent) {
            canvasParent.addEventListener('mousemove', function(e) {
                if (e.clientY > window.innerHeight - 80) {
                    if (scrubberHoverTimer) clearTimeout(scrubberHoverTimer);
                    if (scrubberContainer) scrubberContainer.classList.remove('hidden');
                    scrubberHoverTimer = setTimeout(() => {
                        if (scrubberContainer) scrubberContainer.classList.add('hidden');
                    }, 3000);
                }
            });
        }
    }

    window.addEventListener('mousemove', onMouseMove, false);
    window.addEventListener('resize', onWindowResize, false);
    clock = new THREE.Clock();
}

function createInitialMeshes() {
    if (!root) return;
    initFileInstancedMesh();
    // Zero out all file nodes' targetAlpha so they stay invisible until
    // updateInitialFade gradually reveals them during the fade-in cascade.
    // Without this, addFileInstance -> updateFileMesh lerps from 0 to targetAlpha=1,
    // making files flash visible before the first frame of updateInitialFade.
    if (!_initialFadeComplete) {
        (function zeroTargetAlpha(node) {
            if (!node || !node.isDirectory) return;
            node.childFiles.forEach(f => { f.targetAlpha = 0; f.currentAlpha = 0; });
            node.childDirectories.forEach(zeroTargetAlpha);
        })(root);
    }
    function walk(node) {
        if (node.isDirectory) {
            if (node.depth > 0 && !node.mesh) createDirMesh(node);
            node.childDirectories.forEach(walk);
            node.childFiles.forEach(f => { if (f.instanceId === undefined && !f.pendingRemoval) addFileInstance(f); });
        }
    }
    walk(root);
}

function positionCamera(force = false) {
    if (!root) return;
    // In locked/free mode the camera only repositions on a fresh load
    // (force) — scrubbing must not fight the user's framing.
    if (!force && cameraMode !== 'auto') return;
    // Compute bounds from actual positions (accounts for branch offsets)
    const bounds = computeSubtreeBounds(root);
    const w = bounds.maxX - bounds.minX || root.calculatedOuterWidth || 100;
    const d = bounds.maxZ - bounds.minZ || root.calculatedOuterDepth || 100;
    const camDistance = Math.max(w, d) * 0.8;
    // Center camera target on the midpoint of both branch trees
    const centerX = (bounds.minX + bounds.maxX) / 2;
    const centerZ = (bounds.minZ + bounds.maxZ) / 2;
    // Top-down view: camera directly above looking straight down (Ikeda monochrome aesthetic)
    // CRITICAL: camera X/Z must match centerX/centerZ to avoid a "teleport"
    // jump when the animation loop's auto-fit code repositions the camera.
    camera.position.set(centerX, camDistance, centerZ);
    controls.target.set(centerX, 0, centerZ);
    controls.update();
}

// === Predictive Camera Zoom ===
// Looks ahead at upcoming commits to estimate future scene bounds and
// lerps the camera zoom accordingly so the tree never shrinks out of view.
function predictCameraZoom() {
    if (cameraMode !== 'auto') {
        _cameraTargetY = null;
        return;
    }
    if (!root || commitIndex >= logEntries.length) {
        _cameraTargetY = null;
        return;
    }

    const bounds = computeSubtreeBounds(root);
    const w = (bounds.maxX - bounds.minX) || root.calculatedOuterWidth || 100;
    const d = (bounds.maxZ - bounds.minZ) || root.calculatedOuterDepth || 100;
    const currentDistance = Math.max(w, d) * 0.8;

    // Look ahead at next 5 commits to predict growth
    const lookahead = 5;
    let maxFutureDistance = currentDistance;
    for (let i = 0; i < lookahead && commitIndex + i < logEntries.length; i++) {
        const futureEntry = logEntries[commitIndex + i];
        const branch = futureEntry.branch || primaryBranch || 'main';
        const futurePath = branch !== (primaryBranch || 'main') ? branch + '/' + futureEntry.filepath : futureEntry.filepath;
        const futureNode = getNodeByPath(futurePath);
        if (futureNode && futureNode.isDirectory) {
            // Estimate this directory's eventual radius based on depth
            const futureRadius = futureNode.depth * ORBIT_DIR_RADIUS;
            maxFutureDistance = Math.max(maxFutureDistance, futureRadius * 1.2);
        }
    }

    // Also factor in overall growth trend: remaining commits likely expand tree
    const remaining = logEntries.length - commitIndex;
    const total = logEntries.length;
    const growthPadding = (remaining / total) * 0.4;  // up to 40% extra on first commit

    // Account for deepest future directory — ensures camera zooms far enough
    // to see all files even in large repos where deep directories appear later
    const futureMaxDepth = _maxDirDepthRemaining[commitIndex] || 0;
    const futureMaxRadius = futureMaxDepth * ORBIT_DIR_RADIUS;
    const targetDistance = Math.max(currentDistance, futureMaxRadius * 1.2) * (1 + growthPadding);

    // Trigger Disney bounce zoom when camera needs to make a significant jump
    // to reach the new target (compares target to current camera position,
    // not to previous target — catches accumulated growth over multiple commits)
    if (!_bounceActive && camera && (performance.now() - _lastBounceEndTime > BOUNCE_COOLDOWN)) {
        const effectiveTarget = Math.max(currentDistance, targetDistance);
        const camY = camera.position.y;
        const moveRatio = Math.abs(effectiveTarget - camY) / Math.max(camY, 1);
        if (moveRatio > BOUNCE_THRESHOLD) {
            _bounceActive = true;
            _bounceStartTime = performance.now();
            _bounceTargetY = effectiveTarget;
            _bounceAmplitude = effectiveTarget * BOUNCE_OVERSHOOT;
            _lastBounceEndTime = 0; // reset cooldown
        }
    }

    _lastPredictY = targetDistance;

    _cameraTargetY = targetDistance;
    cameraNeedsAutoFit = true;
}

// === Time scrubber ===

function cleanupScene() {
    // Dispose InstancedMesh for file spheres
    if (fileInstancedMesh) {
        scene.remove(fileInstancedMesh);
        fileInstancedMesh.geometry.dispose();
        fileInstancedMesh.material.dispose();
        const pIndex = pickableObjects.indexOf(fileInstancedMesh);
        if (pIndex !== -1) pickableObjects.splice(pIndex, 1);
        fileInstancedMesh = null;
    }
    fileInstanceCount = 0;
    fileInstanceNodes.length = 0;

    // Remove Directory sphere meshes from the scene
    (function removeDirMeshes(node) {
        if (node.isDirectory) {
            if (node.mesh) {
                scene.remove(node.mesh);
                if (node.mesh.geometry) node.mesh.geometry.dispose();
                if (node.mesh.material) node.mesh.material.dispose();
                node.mesh = null;
            }
            node.childDirectories.forEach(removeDirMeshes);
        }
    })(root);
    // Clear pickableObjects (will be rebuilt by createInitialMeshes)
    pickableObjects.length = 0;

    // Remove user meshes (including outline child meshes)
    users.forEach(userNode => {
        if (userNode.mesh) {
            scene.remove(userNode.mesh);
            // Traverse and dispose all children (outline mesh, etc.)
            userNode.mesh.traverse(child => {
                if (child.geometry) child.geometry.dispose();
                if (child.material) {
                    if (Array.isArray(child.material)) {
                        child.material.forEach(m => m.dispose());
                    } else {
                        child.material.dispose();
                    }
                }
            });
            userNode.mesh = null;
            userNode.edgesLines = null;
        }
    });

    // Return beam visuals to the pool for reuse (not disposed: the pool
    // survives scrubs/resets; beamActions itself is cleared by callers)
    beamActions.forEach(ba => releaseBeamVisual(ba));
    roadLines.forEach(line => {
        scene.remove(line);
        if (line.geometry) line.geometry.dispose();
        if (line.material) {
            if (Array.isArray(line.material)) {
                line.material.forEach(m => m.dispose());
            } else {
                line.material.dispose();
            }
        }
    });
    roadLines = [];
}

function resetToTime(targetTimestamp) {
    if (!logEntries.length) return;

    // Pause simulation during scrub
    simStarted = false;

    // Clean up all existing meshes and data
    cleanupScene();
    initTree();
    fileMap.clear();
    users.clear();
    beamActions.length = 0;

    // Set simulation time to scrubbed position
    simTime = targetTimestamp;
    commitIndex = 0;
    isScrubbing = true;  // Skip beam creation + sim updates during rebuild

    // Re-process all commits up to target timestamp
    while (commitIndex < logEntries.length &&
           logEntries[commitIndex].timestamp <= targetTimestamp) {
        processCommit(logEntries[commitIndex]);
        commitIndex++;
    }

    // During scrubbing, immediately remove all deleted files from the tree.
    // No need for fade-out animation — scrubbing is a discrete state reset.
    // This ensures empty directories are pruned so the constellation
    // reflects the actual repo structure at the scrubbed point in time.
    removeDeletedFilesFromTree(root);
    rebuildLayout();
    _initialFadeComplete = true;  // Instant appear on scrub (no fog-lift)
    createInitialMeshes();
    positionCamera();
    simStarted = true;
    simPaused = true;
    isScrubbing = false;  // Allow animation loop to resume (paused)
    // Async physics settling to find natural tree shape after scrub
    settleCompleteLayout();
    updatePlayPauseButton();
    drawLocChart();
    // Scrub rebuilds all file nodes: drop stale selection, re-apply focus tint
    selectedNode = null;
    refreshInstanceColorsForFocus();
    writeUrlState();
    if (loadingElement) loadingElement.style.display = 'none';
    if (dateElement) dateElement.style.display = 'block';
}

function updatePlayPauseButton() {
    const btn = document.getElementById('play-pause-btn');
    if (!btn) return;
    if (simPaused) {
        btn.textContent = 'Play';
        btn.title = 'Play';
    } else {
        btn.textContent = 'Pause';
        btn.title = 'Pause';
    }
}

// === Lifetime stats, selection, focus, export (P1) ===

function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatDateShort(ts) {
    return new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function buildStats() {
    const data = buildStatsData(logEntries, primaryBranch);
    perFileStats.clear();
    data.perFileStats.forEach((v, k) => perFileStats.set(k, v));
    perAuthorStats.clear();
    data.perAuthorStats.forEach((v, k) => perAuthorStats.set(k, v));
    topChurnedFiles = data.topChurnedFiles;
    topAuthors = data.topAuthors;
    populateFocusSelect();
    renderLeaderboard();
}


function populateFocusSelect() {
    const sel = document.getElementById('stats-focus-select');
    if (!sel) return;
    const current = focusAuthor || '';
    sel.innerHTML = '<option value="">(all)</option>' + [...perAuthorStats.keys()].sort()
        .map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
    sel.value = current;
}

function setFocusAuthor(name) {
    focusAuthor = name || null;
    const sel = document.getElementById('stats-focus-select');
    if (sel) sel.value = focusAuthor || '';
    refreshInstanceColorsForFocus();
    writeUrlState();
}

const _whiteColor = new THREE.Color(0xffffff);
const _dimColor = new THREE.Color(0x3a3a3a);
const _selectColor = new THREE.Color(0xffdd44);

// Single source of truth for file instance colors: focus dimming + selection.
function refreshInstanceColorsForFocus() {
    if (!fileInstancedMesh || !fileInstancedMesh.instanceColor) return;
    for (let i = 0; i < fileInstanceCount; i++) {
        const node = fileInstanceNodes[i];
        if (!node) continue;
        let col = _whiteColor;
        if (focusAuthor) {
            const fs = perFileStats.get(node.fullPath);
            const touched = fs && fs.authors.has(focusAuthor);
            col = touched ? _whiteColor : _dimColor;
        }
        if (node === selectedNode) col = _selectColor;
        fileInstancedMesh.setColorAt(i, col);
    }
    fileInstancedMesh.instanceColor.needsUpdate = true;
}

function ensureSelectionHalo() {
    if (selectionHalo || !scene) return;
    const geo = new THREE.RingGeometry(0.85, 1.0, 40);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffdd44, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false });
    selectionHalo = new THREE.Mesh(geo, mat);
    selectionHalo.rotation.x = -Math.PI / 2;
    selectionHalo.visible = false;
    selectionHalo.renderOrder = 5;
    scene.add(selectionHalo);
}

function updateSelectionHalo() {
    if (!selectionHalo) return;
    if (!selectedNode || !selectedNode.targetPos) { selectionHalo.visible = false; return; }
    selectionHalo.visible = true;
    const p = selectedNode.targetPos;
    selectionHalo.position.set(p.x, 0.5, p.z);
    const r = Math.max((selectedNode.forceSize || 20) * 0.9, 15);
    selectionHalo.scale.set(r, r, r);
}

function openStatsPanel() {
    const panel = document.getElementById('stats-panel');
    if (panel) panel.classList.add('visible');
}

function topAuthorsHtml(authorsMap, limit) {
    return [...authorsMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit || 3)
        .map(([n, c]) => `<li><span class="clickable" data-author="${escapeHtml(n)}">${escapeHtml(n)}</span>: ${c}</li>`).join('');
}

function showFileStats(fs, liveNode) {
    openStatsPanel();
    const title = document.getElementById('stats-title');
    if (title) title.textContent = 'FILE';
    const el = document.getElementById('stats-content');
    if (!el) return;
    const status = !liveNode ? 'not present at current time'
        : (liveNode.pendingRemoval ? 'deleted (fading out)' : 'live');
    el.innerHTML =
        `<div><strong>${escapeHtml(fs.path)}</strong></div><ul>` +
        `<li>Status: ${status}</li>` +
        `<li>Current LOC: ${liveNode ? formatLoc(liveNode.loc || 0) : '—'} (at last touch: ${formatLoc(fs.lastLoc)})</li>` +
        `<li>Lifetime commits: ${fs.commits} (A ${fs.adds} / M ${fs.mods} / D ${fs.dels})</li>` +
        `<li>First: ${formatDateShort(fs.firstTs)} · Last: ${formatDateShort(fs.lastTs)}</li>` +
        `<li>Authors:<ul>${topAuthorsHtml(fs.authors)}</ul></li></ul>`;
    wireAuthorClicks(el);
}

function showDirStats(dirNode) {
    openStatsPanel();
    const title = document.getElementById('stats-title');
    if (title) title.textContent = 'DIRECTORY';
    const el = document.getElementById('stats-content');
    if (!el) return;
    // Live rollup from the tree
    let liveLoc = 0, liveFiles = 0;
    (function walk(n) {
        if (!n.isDirectory) return;
        n.childFiles.forEach(f => { if (!f.pendingRemoval) { liveLoc += f.loc || 0; liveFiles++; } });
        n.childDirectories.forEach(walk);
    })(dirNode);
    // Lifetime rollup from per-file stats under this prefix
    const prefix = (dirNode.fullPath && dirNode.fullPath !== '(root)' ? dirNode.fullPath + '/' : '');
    let commits = 0;
    const authors = new Map();
    for (const fs of perFileStats.values()) {
        if (prefix && !fs.path.startsWith(prefix)) continue;
        commits += fs.commits;
        fs.authors.forEach((c, n) => authors.set(n, (authors.get(n) || 0) + c));
    }
    el.innerHTML =
        `<div><strong>${escapeHtml(dirNode.fullPath || dirNode.name)}</strong></div><ul>` +
        `<li>Live files: ${liveFiles} · Live LOC: ${formatLoc(liveLoc)}</li>` +
        `<li>Lifetime commits under here: ${commits}</li>` +
        `<li>Top authors:<ul>${topAuthorsHtml(authors)}</ul></li></ul>`;
    wireAuthorClicks(el);
}

function showAuthorStats(name) {
    openStatsPanel();
    const au = perAuthorStats.get(name);
    const title = document.getElementById('stats-title');
    if (title) title.textContent = 'AUTHOR';
    const el = document.getElementById('stats-content');
    if (!el) return;
    if (!au) { el.innerHTML = `<div><strong>${escapeHtml(name)}</strong></div><ul><li>No lifetime stats.</li></ul>`; return; }
    el.innerHTML =
        `<div><strong>${escapeHtml(name)}</strong></div><ul>` +
        `<li>Commits: ${au.commits} · Files touched: ${au.files.size}</li>` +
        `<li>First: ${formatDateShort(au.firstTs)} · Last: ${formatDateShort(au.lastTs)}</li></ul>`;
}

function wireAuthorClicks(container) {
    container.querySelectorAll('[data-author]').forEach(span => {
        span.addEventListener('click', () => {
            const name = span.getAttribute('data-author');
            showAuthorStats(name);
            setFocusAuthor(name);
        });
    });
}

function renderLeaderboard() {
    const el = document.getElementById('stats-leaderboard');
    if (!el) return;
    const authorItems = topAuthors.map(a =>
        `<li><span class="clickable" data-author="${escapeHtml(a.name)}">${escapeHtml(a.name)}</span>: ${a.commits} commits, ${a.files.size} files</li>`).join('');
    const fileItems = topChurnedFiles.map(f =>
        `<li><span class="clickable" data-path="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span>: ${f.commits}</li>`).join('');
    el.innerHTML =
        `<div class="section-title">TOP AUTHORS</div><ul>${authorItems}</ul>` +
        `<div class="section-title">MOST CHURNED FILES</div><ul>${fileItems}</ul>`;
    wireAuthorClicks(el);
    el.querySelectorAll('[data-path]').forEach(span => {
        span.addEventListener('click', () => selectFileByPath(span.getAttribute('data-path')));
    });
}

function selectFileByPath(path) {
    const liveNode = fileMap.get(path) || null;
    selectedNode = liveNode;
    ensureSelectionHalo();
    refreshInstanceColorsForFocus();
    writeUrlState();
    const fs = perFileStats.get(path);
    if (fs) showFileStats(fs, liveNode);
    else if (liveNode) {
        // No lifetime entry (shouldn't happen) — minimal panel
        openStatsPanel();
        const el = document.getElementById('stats-content');
        if (el) el.innerHTML = `<div><strong>${escapeHtml(path)}</strong></div><ul><li>${formatLoc(liveNode.loc || 0)} LOC · ${liveNode.count} commits</li></ul>`;
    }
    return !!fs || !!liveNode;
}

function selectNode(nodeData, type) {
    selectedNode = nodeData || null;
    ensureSelectionHalo();
    refreshInstanceColorsForFocus();
    writeUrlState();
    if (!nodeData) return;
    if (type === 'File') {
        const fs = perFileStats.get(nodeData.fullPath);
        if (fs) showFileStats(fs, nodeData);
    } else if (type === 'Directory') {
        showDirStats(nodeData);
    }
}

function clearSelection() {
    selectedNode = null;
    refreshInstanceColorsForFocus();
    writeUrlState();
    const el = document.getElementById('stats-content');
    if (el) el.innerHTML = 'Click a file or directory in the scene,<br>or pick from the leaderboards below.';
}

function pickNodeAt(clientX, clientY) {
    if (!raycaster || !mouse || !camera) return null;
    mouse.x = (clientX / window.innerWidth) * 2 - 1;
    mouse.y = -(clientY / window.innerHeight) * 2 + 1;
    raycaster.setFromCamera(mouse, camera);
    const intersects = raycaster.intersectObjects(pickableObjects, false);
    for (const hit of intersects) {
        if (hit.instanceId !== undefined) {
            if (fileInstanceNodes[hit.instanceId]) {
                return { nodeData: fileInstanceNodes[hit.instanceId], type: 'File' };
            }
        } else if (hit.object && hit.object.userData && hit.object.userData.nodeData) {
            return { nodeData: hit.object.userData.nodeData, type: 'Directory' };
        }
    }
    // Directory proximity fallback (same 30px forgiveness zone as tooltips)
    let closest = null, closestDist = Infinity;
    const pos = new THREE.Vector3();
    for (const obj of pickableObjects) {
        if (!(obj.userData && obj.userData.type === 'Directory' && obj.userData.nodeData)) continue;
        obj.getWorldPosition(pos);
        const ndc = pos.clone().project(camera);
        const sx = ((ndc.x + 1) / 2) * window.innerWidth;
        const sy = ((-ndc.y + 1) / 2) * window.innerHeight;
        const d = Math.hypot(sx - clientX, sy - clientY);
        if (d < 30 && d < closestDist) { closestDist = d; closest = obj; }
    }
    if (closest) return { nodeData: closest.userData.nodeData, type: 'Directory' };
    return null;
}

function setupCanvasSelection() {
    const el = renderer ? renderer.domElement : null;
    if (!el) return;
    let downX = 0, downY = 0, downT = 0;
    el.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; downT = performance.now(); });
    el.addEventListener('pointerup', (e) => {
        const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
        if (moved > 6 || performance.now() - downT > 500) return;  // it was a camera drag
        const hit = pickNodeAt(e.clientX, e.clientY);
        if (hit) selectNode(hit.nodeData, hit.type);
        else clearSelection();
    });
}

function renderSearchResults(query) {
    const el = document.getElementById('stats-search-results');
    if (!el) return;
    const q = (query || '').trim().toLowerCase();
    if (!q) { el.innerHTML = ''; return; }
    const matches = [];
    for (const fs of perFileStats.values()) {
        if (fs.path.toLowerCase().includes(q)) {
            matches.push(fs);
            if (matches.length >= 8) break;
        }
    }
    el.innerHTML = matches.length
        ? '<ul>' + matches.map(f => `<li><span class="clickable" data-path="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span> (${f.commits})</li>`).join('') + '</ul>'
        : '<div>No matches.</div>';
    el.querySelectorAll('[data-path]').forEach(span => {
        span.addEventListener('click', () => selectFileByPath(span.getAttribute('data-path')));
    });
}

function setupStatsUI() {
    const panel = document.getElementById('stats-panel');
    const closeBtn = document.getElementById('stats-close-btn');
    if (closeBtn && panel) closeBtn.addEventListener('click', () => panel.classList.remove('visible'));
    const toggleBtn = document.getElementById('stats-toggle-btn');
    if (toggleBtn && panel) toggleBtn.addEventListener('click', () => {
        panel.classList.toggle('visible');
        if (panel.classList.contains('visible')) renderLeaderboard();
    });
    const search = document.getElementById('stats-search');
    if (search) {
        search.addEventListener('input', () => renderSearchResults(search.value));
        search.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                const first = document.querySelector('#stats-search-results [data-path]');
                if (first) selectFileByPath(first.getAttribute('data-path'));
            }
        });
    }
    const focusSel = document.getElementById('stats-focus-select');
    if (focusSel) focusSel.addEventListener('change', () => setFocusAuthor(focusSel.value || null));
    setupCanvasSelection();
}

// === LOC chart interaction: hover readout + click-to-scrub ===

function locSeriesPointAtTs(ts) {
    if (!locSeries.length) return null;
    let lo = 0, hi = locSeries.length - 1, best = locSeries[0];
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (locSeries[mid].ts <= ts) { best = locSeries[mid]; lo = mid + 1; }
        else hi = mid - 1;
    }
    return best;
}

function setupLocChartInteraction() {
    const canvas = document.getElementById('loc-chart');
    if (!canvas) return;
    const tsAtEvent = (e) => {
        const rect = canvas.getBoundingClientRect();
        const cssW = rect.width || 264;
        const frac = Math.min(1, Math.max(0, ((e.clientX - rect.left) - 6) / (cssW - 12)));
        return minTimestamp + frac * ((maxTimestamp - minTimestamp) || 1);
    };
    canvas.addEventListener('mousemove', (e) => {
        const point = locSeriesPointAtTs(tsAtEvent(e));
        const changed = (!locHover || !point) || locHover.ts !== point.ts;
        locHover = point;
        if (changed) { _locChartLastDrawnIndex = -1; drawLocChart(); }
    });
    canvas.addEventListener('mouseleave', () => {
        if (locHover) { locHover = null; _locChartLastDrawnIndex = -1; drawLocChart(); }
    });
    canvas.addEventListener('click', (e) => {
        const ts = tsAtEvent(e);
        if (logEntries.length) resetToTime(ts);
    });
}

// === Export: PNG snapshot + WebM recording ===

function downloadBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function snapshotPNG() {
    if (!renderer || !scene || !camera) return;
    renderer.render(scene, camera);
    renderer.domElement.toBlob((blob) => {
        if (blob) downloadBlob(blob, 'phource-snapshot.png');
    }, 'image/png');
}

function toggleRecording() {
    const btn = document.getElementById('record-btn');
    if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
        return;
    }
    if (!renderer || !renderer.domElement.captureStream || typeof MediaRecorder === 'undefined') {
        console.warn('phource: canvas recording not supported in this browser');
        return;
    }
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
    const stream = renderer.domElement.captureStream(60);
    mediaRecorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8000000 });
    recordedChunks = [];
    mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) recordedChunks.push(e.data); };
    mediaRecorder.onstop = () => {
        const blob = new Blob(recordedChunks, { type: 'video/webm' });
        downloadBlob(blob, 'phource.webm');
        if (btn) { btn.classList.remove('recording'); btn.textContent = 'Record'; }
    };
    mediaRecorder.start(250);
    if (btn) { btn.classList.add('recording'); btn.textContent = 'Stop ■'; }
}

// === GIF export ===
// Plays the whole history from the start at boosted speed with the camera
// locked, capturing a frame every GIF_FRAME_MS wall-clock ms, then encodes
// an animated GIF (gifenc.js). The pre-capture state (time, camera, speed,
// paused) is restored afterwards. Click GIF again while capturing to cancel.
const GIF_TARGET_WIDTH = 720;
const GIF_FRAME_MS = 100;
const GIF_DELAY_CS = 10;
const GIF_MAX_FRAMES = 240;
let gifCapture = null;
let gifCanvas = null;
let lastGifBytes = 0;

function gifStatus(text) {
    const el = document.getElementById('gif-status');
    if (el) el.textContent = text;
}

function startGifCapture() {
    if (!renderer || !scene || !camera || !logEntries.length) return;
    const btn = document.getElementById('gif-btn');
    const saved = {
        simTime, paused: simPaused, speed: playbackSpeed, camMode: cameraMode,
        camPos: camera.position.clone(), target: controls ? controls.target.clone() : null,
    };
    resetToTime(minTimestamp);
    setCameraMode('locked');
    // Boost playback so the whole history fits ~GIF_MAX_FRAMES captures.
    const estFrames = (locSeries.length * SECONDS_PER_COMMIT) / 8 * (1000 / GIF_FRAME_MS);
    const boost = estFrames > GIF_MAX_FRAMES ? 8 * (estFrames / GIF_MAX_FRAMES) : 8;
    playbackSpeed = boost;
    const speedSel = document.getElementById('speed-select');
    if (speedSel) speedSel.value = String(boost);
    const srcW = renderer.domElement.width, srcH = renderer.domElement.height;
    const W = Math.min(GIF_TARGET_WIDTH, srcW);
    const H = Math.max(2, Math.round(W * srcH / srcW));
    gifCanvas = gifCanvas || document.createElement('canvas');
    gifCanvas.width = W; gifCanvas.height = H;
    gifCapture = {
        frames: [], W, H, lastAt: 0, endedAt: 0, saved,
        ctx: gifCanvas.getContext('2d', { willReadFrequently: true }),
    };
    simPaused = false;
    updatePlayPauseButton();
    if (btn) btn.textContent = 'Stop GIF';
    gifStatus('Capturing history as GIF (camera locked)... click GIF again to cancel');
}

function gifCaptureTick() {
    if (!gifCapture) return;
    const now = performance.now();
    const ended = simTime >= maxTimestamp && commitIndex >= logEntries.length;
    if (ended && !gifCapture.endedAt) gifCapture.endedAt = now;
    if (now - gifCapture.lastAt >= GIF_FRAME_MS) {
        gifCapture.lastAt = now;
        try {
            gifCapture.ctx.drawImage(renderer.domElement, 0, 0, gifCapture.W, gifCapture.H);
            gifCapture.frames.push({ data: gifCapture.ctx.getImageData(0, 0, gifCapture.W, gifCapture.H).data });
        } catch (e) { /* tainted/unavailable canvas: skip frame */ }
        if (gifCapture.frames.length % 10 === 0) {
            gifStatus(`Capturing GIF... ${gifCapture.frames.length} frames`);
        }
    }
    if (ended && now - gifCapture.endedAt >= 300) finishGifCapture(false);
}

function finishGifCapture(cancelled) {
    if (!gifCapture) return;
    const cap = gifCapture;
    gifCapture = null;
    const btn = document.getElementById('gif-btn');
    if (btn) btn.textContent = 'GIF';
    // Restore pre-capture state.
    playbackSpeed = cap.saved.speed;
    const speedSel = document.getElementById('speed-select');
    if (speedSel) speedSel.value = String(cap.saved.speed);
    setCameraMode(cap.saved.camMode);
    if (camera) camera.position.copy(cap.saved.camPos);
    if (controls && cap.saved.target) controls.target.copy(cap.saved.target);
    resetToTime(cap.saved.simTime);
    simPaused = cap.saved.paused;
    updatePlayPauseButton();
    if (cancelled || cap.frames.length === 0) {
        gifStatus(cancelled ? 'GIF capture cancelled' : 'GIF capture produced no frames');
        return;
    }
    gifStatus(`Encoding GIF (${cap.frames.length} frames)...`);
    setTimeout(() => {
        try {
            const bytes = encodeGif(cap.frames, cap.W, cap.H, GIF_DELAY_CS);
            lastGifBytes = bytes.length;
            downloadBlob(new Blob([bytes], { type: 'image/gif' }), 'phource.gif');
            gifStatus(`GIF saved: ${cap.frames.length} frames, ${Math.round(bytes.length / 1024)} KB`);
            setTimeout(() => gifStatus(''), 8000);
        } catch (e) {
            gifStatus('GIF encode failed: ' + e.message);
        }
    }, 30);
}

function toggleGifCapture() {
    if (gifCapture) finishGifCapture(true);
    else startGifCapture();
}

function setCameraMode(mode) {
    if (!['auto', 'locked', 'free'].includes(mode)) return cameraMode;
    cameraMode = mode;
    if (controls) controls.enabled = (mode !== 'locked');
    if (mode !== 'auto') {
        _bounceActive = false;
        cameraNeedsAutoFit = false;
        _cameraTargetY = null;
    } else {
        cameraNeedsAutoFit = true;  // resume fitting on the next frame
    }
    const sel = document.getElementById('camera-mode-select');
    if (sel) sel.value = mode;
    writeUrlState();
    return cameraMode;
}

// === Shareable URL state ===
// Source params (log/branchLog/pr/demo) are tracked in urlState and mutated
// by loaders; view params (t/cam/focus/sel/speed/day) are serialized from
// live state on every discrete change. The GitHub token is NEVER written
// to the URL (it lives in localStorage only).
let urlState = { log: null, branchLog: null, pr: null, demo: false };

function writeUrlState() {
    const qs = new URLSearchParams();
    if (urlState.log) qs.set('log', urlState.log);
    if (urlState.branchLog) qs.set('branchLog', urlState.branchLog);
    if (urlState.pr) qs.set('pr', urlState.pr);
    if (urlState.demo) qs.set('demo', '1');
    if (logEntries.length && maxTimestamp > minTimestamp) {
        const frac = Math.min(1, Math.max(0, (simTime - minTimestamp) / (maxTimestamp - minTimestamp)));
        qs.set('t', String(Math.round(frac * 10000) / 10000));
    }
    if (cameraMode !== 'auto') qs.set('cam', cameraMode);
    if (focusAuthor) qs.set('focus', focusAuthor);
    if (selectedNode && selectedNode.fullPath) qs.set('sel', selectedNode.fullPath);
    if (playbackSpeed !== 1) qs.set('speed', String(playbackSpeed));
    if (batchByDay) qs.set('day', '1');
    const s = qs.toString();
    window.history.replaceState(null, '', s ? ('?' + s) : window.location.pathname);
}

function selectByPath(p) {
    if (selectFileByPath(p)) return true;
    let found = null;
    (function walk(n) {
        if (found || !n || !n.isDirectory) return;
        if (n.fullPath === p) { found = n; return; }
        n.childDirectories.forEach(walk);
    })(root);
    if (found) { selectNode(found, 'Directory'); return true; }
    return false;
}

// Apply view params once after the initial load (and any ?pr= load):
// camera -> focus -> day -> time scrub -> selection (order matters:
// scrubbing rebuilds nodes, so selection must come after the time jump).
function applyUrlState() {
    const params = new URLSearchParams(window.location.search);
    const cam = params.get('cam');
    if (['auto', 'locked', 'free'].includes(cam)) setCameraMode(cam);
    const focus = params.get('focus');
    if (focus) setFocusAuthor(focus);
    if (params.get('day') === '1') {
        batchByDay = true;
        const cb = document.getElementById('day-batch-checkbox');
        if (cb) cb.checked = true;
    }
    const t = parseFloat(params.get('t'));
    if (Number.isFinite(t) && logEntries.length) {
        const frac = Math.min(1, Math.max(0, t));
        resetToTime(minTimestamp + frac * (maxTimestamp - minTimestamp));
    }
    const sel = params.get('sel');
    if (sel) selectByPath(sel);
}

function setupPlaybackUI() {
    const speedSel = document.getElementById('speed-select');
    if (speedSel) speedSel.addEventListener('change', () => {
        playbackSpeed = parseFloat(speedSel.value) || 1;
        writeUrlState();
    });
    const dayBox = document.getElementById('day-batch-checkbox');
    if (dayBox) dayBox.addEventListener('change', () => { batchByDay = !!dayBox.checked; writeUrlState(); });
    const snapBtn = document.getElementById('snapshot-btn');
    if (snapBtn) snapBtn.addEventListener('click', snapshotPNG);
    const recBtn = document.getElementById('record-btn');
    if (recBtn) recBtn.addEventListener('click', toggleRecording);
    const gifBtn = document.getElementById('gif-btn');
    if (gifBtn) gifBtn.addEventListener('click', toggleGifCapture);
    const camSel = document.getElementById('camera-mode-select');
    if (camSel) camSel.addEventListener('change', () => setCameraMode(camSel.value));
}

// === Help overlay + keyboard shortcuts ===
function toggleHelp(force) {
    const overlay = document.getElementById('help-overlay');
    if (!overlay) return;
    const show = force !== undefined ? force : overlay.classList.contains('hidden');
    overlay.classList.toggle('hidden', !show);
}

function setupKeyboardShortcuts() {
    const helpBtn = document.getElementById('help-btn');
    if (helpBtn) helpBtn.addEventListener('click', () => toggleHelp());
    const closeBtn = document.getElementById('help-close-btn');
    if (closeBtn) closeBtn.addEventListener('click', () => toggleHelp(false));
    const overlay = document.getElementById('help-overlay');
    if (overlay) overlay.addEventListener('click', (e) => {
        if (e.target === overlay) toggleHelp(false);
    });

    document.addEventListener('keydown', (e) => {
        const tag = (e.target && e.target.tagName || '').toLowerCase();
        // Never hijack typing in inputs/selects/textareas.
        if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
        if (e.key === 'Escape') { toggleHelp(false); return; }
        if (e.key === '?' || (e.key === '/' && e.shiftKey)) { toggleHelp(); return; }
        if (e.key === ' ') {
            // Let native button activation handle Space on buttons.
            if (tag === 'button') return;
            e.preventDefault();
            const btn = document.getElementById('play-pause-btn');
            if (btn) btn.click();
            return;
        }
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            if (!logEntries.length || maxTimestamp <= minTimestamp) return;
            e.preventDefault();
            const step = (e.shiftKey ? 0.1 : 0.01) * (maxTimestamp - minTimestamp);
            const dir = e.key === 'ArrowRight' ? 1 : -1;
            const target = Math.min(maxTimestamp, Math.max(minTimestamp, simTime + dir * step));
            resetToTime(target);
            return;
        }
        if (e.key === '1') setCameraMode('auto');
        else if (e.key === '2') setCameraMode('locked');
        else if (e.key === '3') setCameraMode('free');
    });
}

// === Loading a log file dropped/picked by the user ===
// Replaces the current simulation with the dropped/picked log's history.
// Mirrors the post-load sequence in init(): reset state, precompute series,
// process the initial timestamp batch silently, fade in.

function loadEntriesFromText(text, branchName = 'main', replace = true) {
    // Content now lives in memory; drop addressable source params.
    urlState.log = null;
    urlState.branchLog = null;
    const rawEntries = parseLogText(text);
    if (rawEntries.length === 0) {
        if (loadingElement) {
            loadingElement.textContent = 'No valid log entries in that file.';
            loadingElement.style.color = 'red';
            loadingElement.style.display = 'block';
        }
        return false;
    }

    // Full state reset (same order as resetToTime). With replace=false the
    // new entries are appended as an additional branch instead.
    cleanupScene();
    initTree();
    fileMap.clear();
    users.clear();
    beamActions.length = 0;
    _beamOffsetMap.clear();
    selectedNode = null;
    if (replace) {
        logEntries.length = 0;
        loadedBranches.length = 0;
        primaryBranch = null;
    }
    registerEntries(rawEntries, branchName);
    logEntries.sort((a, b) => a.timestamp - b.timestamp);

    fileInstanceCapacity = computeInstanceCapacity();
    simTime = logEntries[0].timestamp;
    minTimestamp = logEntries[0].timestamp;
    maxTimestamp = logEntries[logEntries.length - 1].timestamp;
    computeMaxDirDepthRemaining();
    buildLocSeries();
    buildStats();

    commitIndex = 0;
    isScrubbing = true;
    _initialFadeComplete = false;
    _initialFadeStart = performance.now() + INITIAL_FADE_DELAY * 1000;
    _initialFadeMaxRadius = 1;
    while (commitIndex < logEntries.length &&
           logEntries[commitIndex].timestamp <= simTime) {
        processCommit(logEntries[commitIndex]);
        commitIndex++;
    }
    removeDeletedFilesFromTree(root);

    rebuildLayout();
    (function walk(n) {
        if (n.targetPos) {
            const dist = Math.sqrt(n.targetPos.x * n.targetPos.x + n.targetPos.z * n.targetPos.z);
            if (dist > _initialFadeMaxRadius) _initialFadeMaxRadius = dist;
        }
        if (n.isDirectory) n.childDirectories.forEach(walk);
    })(root);
    _initialFadeMaxRadius = Math.max(_initialFadeMaxRadius, 1);

    createInitialMeshes();
    positionCamera(true);
    _locChartLastDrawnIndex = -1;
    drawLocChart();
    isScrubbing = false;
    simStarted = true;
    simPaused = false;
    updatePlayPauseButton();

    const banner = document.getElementById('demo-banner');
    if (banner) banner.style.display = 'none';
    if (loadingElement) loadingElement.style.display = 'none';
    if (dateElement) dateElement.style.display = 'block';
    if (scrubberElement) scrubberElement.parentElement.classList.remove('hidden');
    return true;
}

async function loadLogFile(file, asBranch = false) {
    try {
        const text = await file.text();
        loadEntriesFromText(text, asBranch ? 'branch' : 'main', !asBranch);
    } catch (e) {
        console.error('phource: failed to read dropped file', e);
    }
}

// Paste-a-PR-URL: try the local backend first (accurate clone+generate),
// fall back to GitHub API mode (works on static hosting, degraded base).
async function loadPrFromUrl(url) {
    const statusEl = document.getElementById('pr-status');
    const setStatus = (t) => { if (statusEl) statusEl.textContent = t; };
    const parsed = parsePrUrl(url);
    if (!parsed) {
        setStatus('Not a recognisable GitHub PR URL (expected github.com/owner/repo/pull/N)');
        return;
    }
    try {
        setStatus('Asking local backend to fetch PR (clone + generate)...');
        const resp = await fetch('/api/pr', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url }),
        });
        const info = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(info.error || ('Backend HTTP ' + resp.status));
        setStatus('Loading logs...');
        const baseText = await (await fetch(`/api/pr/${info.id}/base.log`)).text();
        loadEntriesFromText(baseText, 'main', true);
        const branchText = await (await fetch(`/api/pr/${info.id}/branch.log`)).text();
        loadEntriesFromText(branchText, 'branch', false);
        setStatus(`PR loaded (local backend): ${info.baseEntries} base + ${info.branchEntries} PR entries (${info.baseBranch} vs ${info.headBranch})`);
        urlState.pr = url;
        writeUrlState();
        return;
    } catch (backendErr) {
        setStatus(`Local backend unavailable (${backendErr.message}) - trying GitHub API mode...`);
    }
    try {
        await loadPrViaApi(parsed.owner, parsed.repo, parsed.pr, setStatus);
        urlState.pr = url;
        writeUrlState();
    } catch (apiErr) {
        setStatus('PR load failed: ' + apiErr.message);
    }
}

// GitHub-API mode: no backend needed (works on the static Pages demo).
// Base shown as a snapshot log (size-estimated LOC); PR files seeded from
// base-tree contents where feasible. Rate limits apply (60/hr without a
// token, 5,000/hr with the optional token stored in localStorage).
async function loadPrViaApi(owner, repo, pr, setStatus) {
    const token = localStorage.getItem('phourceGithubToken') || '';
    const gh = async (p) => {
        const headers = {
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
        };
        if (token) headers['Authorization'] = 'Bearer ' + token;
        const r = await fetch('https://api.github.com' + p, { headers });
        if (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0') {
            throw new Error('GitHub API rate limit exhausted - add a token or wait for the reset');
        }
        if (!r.ok) throw new Error(`GitHub API ${r.status} on ${p}`);
        return r.json();
    };
    const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    setStatus('API mode: fetching PR metadata...');
    const prInfo = await gh(`${repoPath}/pulls/${pr}`);

    setStatus('API mode: fetching PR commits...');
    const commitStubs = [];
    for (let page = 1; ; page++) {
        const arr = await gh(`${repoPath}/pulls/${pr}/commits?per_page=100&page=${page}`);
        commitStubs.push(...arr);
        if (arr.length < 100) break;
        if (page >= 3) { setStatus('API mode: PR has >300 commits - showing the first 300'); break; }
    }

    const prCommits = [];
    for (let i = 0; i < commitStubs.length; i++) {
        const c = commitStubs[i];
        setStatus(`API mode: fetching commit ${i + 1}/${commitStubs.length} files...`);
        const detail = await gh(`${repoPath}/commits/${c.sha}`);
        prCommits.push({
            timestamp: Math.floor(Date.parse(c.commit.committer.date) / 1000),
            author: (c.commit.author && c.commit.author.name) || (c.author && c.author.login) || 'unknown',
            files: detail.files || [],
        });
    }

    // Seed LOCs from base-tree contents (and detect binaries), capped to
    // keep request counts sane on huge PRs; unseeded files go delta-only.
    const distinctPaths = new Set();
    for (const c of prCommits) for (const f of c.files) {
        distinctPaths.add(f.filename);
        if (f.previous_filename) distinctPaths.add(f.previous_filename);
    }
    const seedLocs = new Map();
    const binaryPaths = new Set();
    const seedList = [...distinctPaths];
    const seedCap = 120;
    for (let i = 0; i < Math.min(seedList.length, seedCap); i++) {
        const p = seedList[i];
        setStatus(`API mode: seeding base LOC for ${p} (${i + 1}/${Math.min(seedList.length, seedCap)})...`);
        try {
            const content = await gh(`${repoPath}/contents/${p.split('/').map(encodeURIComponent).join('/')}?ref=${prInfo.base.sha}`);
            if (content.type === 'file' && content.encoding === 'base64' && content.content) {
                const bytes = Uint8Array.from(atob(content.content.replace(/\n/g, '')), (ch) => ch.charCodeAt(0));
                let isBinary = false;
                for (let j = 0; j < Math.min(bytes.length, 8000); j++) {
                    if (bytes[j] === 0) { isBinary = true; break; }
                }
                if (isBinary) binaryPaths.add(p);
                else {
                    let loc = 0;
                    for (const b of bytes) if (b === 10) loc++;
                    if (bytes.length && bytes[bytes.length - 1] !== 10) loc++;
                    seedLocs.set(p, loc);
                }
            }
        } catch (e) {
            // 404 = file did not exist at base (new in PR): seed stays 0.
            // Other errors: delta-only fallback for this file.
        }
    }

    setStatus('API mode: fetching base tree snapshot...');
    const baseCommit = await gh(`${repoPath}/commits/${prInfo.base.sha}`);
    const tree = await gh(`${repoPath}/git/trees/${prInfo.base.sha}?recursive=1`);
    const snapLines = buildSnapshotLines(
        tree.tree || [],
        Math.floor(Date.parse(baseCommit.commit.committer.date) / 1000),
        (baseCommit.commit.author && baseCommit.commit.author.name) || 'base snapshot',
        prInfo.base.ref,
        (entry) => entry.size != null ? Math.max(1, Math.round(entry.size / 45)) : 1,
    );
    const branchLines = buildPrLogLines(prCommits, seedLocs, binaryPaths, prInfo.head.ref);

    if (snapLines.length) loadEntriesFromText(snapLines.join('\n') + '\n', 'main', true);
    if (branchLines.length) loadEntriesFromText(branchLines.join('\n') + '\n', 'branch', false);
    setStatus(`PR loaded (API mode): ${snapLines.length} base snapshot + ${branchLines.length} PR entries (${prInfo.base.ref} vs ${prInfo.head.ref})${tree.truncated ? ' - base tree truncated by GitHub API' : ''}`);
}

function setupPrLoader() {
    const input = document.getElementById('pr-url-input');
    const btn = document.getElementById('load-pr-btn');
    const tokenInput = document.getElementById('github-token-input');
    if (tokenInput) {
        tokenInput.value = localStorage.getItem('phourceGithubToken') || '';
        tokenInput.addEventListener('change', () => {
            const v = tokenInput.value.trim();
            if (v) localStorage.setItem('phourceGithubToken', v);
            else localStorage.removeItem('phourceGithubToken');
        });
    }
    if (!input || !btn) return;
    const submit = () => {
        const url = input.value.trim();
        if (url) loadPrFromUrl(url);
    };
    btn.addEventListener('click', submit);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
}

function setupLogFileLoading() {
    const btn = document.getElementById('load-log-btn');
    const input = document.getElementById('log-file-input');
    if (btn && input) {
        btn.addEventListener('click', () => input.click());
        input.addEventListener('change', () => {
            if (input.files && input.files[0]) loadLogFile(input.files[0], false);
            input.value = '';
        });
    }
    const branchBtn = document.getElementById('load-branch-btn');
    const branchInput = document.getElementById('branch-file-input');
    if (branchBtn && branchInput) {
        branchBtn.addEventListener('click', () => branchInput.click());
        branchInput.addEventListener('change', () => {
            if (branchInput.files && branchInput.files[0]) loadLogFile(branchInput.files[0], true);
            branchInput.value = '';
        });
    }
    window.addEventListener('dragover', (e) => { e.preventDefault(); });
    window.addEventListener('drop', (e) => {
        e.preventDefault();
        const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (file) loadLogFile(file);
    });
}

async function init() {
    initTree();
    setupScene();
    setupLogFileLoading();
    setupPrLoader();
    setupStatsUI();
    setupPlaybackUI();
    setupKeyboardShortcuts();
    setupLocChartInteraction();
    try {
        // Log source priority: ?log=<url> param, then phource.log, then the
        // bundled gource demo log (flagged with a banner so it can't be
        // mistaken for the visitor's own history).
        const params = new URLSearchParams(window.location.search);
        const logParam = params.get('log');
        const branchLogParam = params.get('branchLog');
        urlState.log = logParam;
        urlState.branchLog = branchLogParam;
        urlState.pr = params.get('pr');
        urlState.demo = params.has('demo');
        const pendingPr = params.get('pr');
        // Optional demo mode (?demo=1, used by the hosted Pages demo): show a
        // banner making clear the data is fictional sample generated log.
        if (params.has('demo') || logParam === 'demo.log') {
            const banner = document.getElementById('demo-banner');
            if (banner) {
                banner.textContent = 'Demo: fictional NovaStore repository (generated sample data - not a real project). Load your own history with Load log... / drag & drop, or run: npx phource <repo>';
                banner.style.display = 'block';
            }
        }
        const speedParam = parseFloat(params.get('speed'));
        if (Number.isFinite(speedParam) && speedParam > 0 && window.__phourceDebug) {
            window.__phourceDebug.setSpeed(speedParam);
        }
        let usedDemoFallback = false;
        if (pendingPr) {
            // ?pr= present: skip the default log; PR load below replaces it.
        } else if (logParam) {
            await loadLog(logParam, 'main');
        } else {
            try {
                await loadLog('phource.log', 'main');
            } catch (e) {
                usedDemoFallback = true;
                await loadLog('test-gource-log.phource', 'main');
            }
        }
        if (usedDemoFallback) {
            const banner = document.getElementById('demo-banner');
            if (banner) banner.style.display = 'block';
        }

        // Load secondary branch log for side-by-side comparison (if it exists)
        if (!pendingPr) try {
            await loadLog(branchLogParam || 'phource-branch.log', 'branch');
        } catch (e) {
            // No secondary branch log — single-branch mode is fine
        }

        // Sort all entries by timestamp (merges both branches)
        logEntries.sort((a, b) => a.timestamp - b.timestamp);

        // Size file instance capacity from this log (no fixed 3,000 ceiling)
        fileInstanceCapacity = computeInstanceCapacity();

        simTime = logEntries.length > 0 ? logEntries[0].timestamp : 0;

        // Pre-compute max directory depth for remaining commits (for zoom planning)
        // This ensures the camera always zooms out enough to see all future files
        computeMaxDirDepthRemaining();

        // Initialize scrubber timestamps
        if (logEntries.length > 0) {
            minTimestamp = logEntries[0].timestamp;
            maxTimestamp = logEntries[logEntries.length - 1].timestamp;
        }

        // Pre-compute total-LOC-over-history series for the chart overlay
        // (primaryBranch is resolved by now, so branch prefixes match processCommit)
        buildLocSeries();

        // Lifetime per-file/per-author stats for the stats panel
        buildStats();

        // Process initial commits WITHOUT beams (scrubbing mode prevents
        // beam creation and action pushing). Tree builds silently, then
        // fades in with cascade effect.
        // IMPORTANT: Set _initialFadeComplete=false BEFORE rebuildLayout() and
        // createInitialMeshes() so that createDirMesh and createRoadLines
        // see the fade state and start at opacity 0 / scale 0.
        isScrubbing = true;
        _initialFadeComplete = false;
        _initialFadeStart = performance.now() + INITIAL_FADE_DELAY * 1000;
        while (commitIndex < logEntries.length &&
               logEntries[commitIndex].timestamp <= simTime) {
            processCommit(logEntries[commitIndex]);
            commitIndex++;
        }

        // Remove files deleted in the initial commit batch before building
        // the layout, so the constellation reflects the actual repo structure.
        removeDeletedFilesFromTree(root);

        rebuildLayout();
        (function walk(n) {
            if (n.targetPos) {
                const dist = Math.sqrt(n.targetPos.x * n.targetPos.x + n.targetPos.z * n.targetPos.z);
                if (dist > _initialFadeMaxRadius) _initialFadeMaxRadius = dist;
            }
            if (n.isDirectory) n.childDirectories.forEach(walk);
        })(root);
        _initialFadeMaxRadius = Math.max(_initialFadeMaxRadius, 1);

        createInitialMeshes();
        positionCamera(true);
        drawLocChart();
        isScrubbing = false;

        // Simulation starts after fade completes (set in updateInitialFade)

        // Position user at root — appears first, before tree fades in
        if (users.size > 0) {
            const userNode = users.values().next().value;
            userNode.pos.set(0, USER_HEIGHT, 0);
            userNode.vel.set(0, 0, 0);
            userNode.targetPos.copy(userNode.pos);
            userNode.lastActionTime = simTime;
            // Show user sprite immediately
            userNode.mesh.material.opacity = 1;
            userNode.mesh.material.needsUpdate = true;
            if (userNode.edgesLines) {
                userNode.edgesLines.material.opacity = 1;
                userNode.edgesLines.material.needsUpdate = true;
            }
        }

        loadingElement.style.display = 'none';
        dateElement.style.display = 'block';
        if (scrubberElement) scrubberElement.parentElement.classList.remove('hidden');
        if (pendingPr) await loadPrFromUrl(pendingPr);
        applyUrlState();
    } catch (error) {
        console.error('phource init error:', error);
        loadingElement.textContent = `Error: ${error.message}`;
        loadingElement.style.color = 'red';
    }
    animate();
}

// === Initial fog-lift animation ===
// Fades in the initial tree state with a cascading wave effect:
//   1. User cone appears instantly (0s)
//   2. Road lines radiate from root (0.0-0.3s)
//   3. Directory spheres materialize depth-by-depth (0.2-1.5s)
//   4. File instances fade in depth-by-depth (0.8-2.5s)
// All elements settle at full opacity when complete, then simulation starts.
function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }

function updateInitialFade(dt) {
    if (_initialFadeStart === 0) return;
    const elapsed = (performance.now() - _initialFadeStart) / 1000;  // seconds
    if (elapsed < 0) return;  // Still in delay period

    const t = Math.min(elapsed / INITIAL_FADE_DURATION, 1.0);

    // --- User cone: visible from the very start ---
    if (users.size > 0) {
        const userNode = users.values().next().value;
        if (userNode.mesh) {
            userNode.mesh.material.opacity = easeOutCubic(t);
            userNode.mesh.material.needsUpdate = true;
            if (userNode.edgesLines) {
                userNode.edgesLines.material.opacity = easeOutCubic(t);
                userNode.edgesLines.material.needsUpdate = true;
            }
        }
    }

    // --- Road lines: fade in from root outward (0.0 - 0.3s) ---
    const roadFadeEnd = 0.3;
    const roadProgress = THREE.MathUtils.smoothstep(t / roadFadeEnd, 0, 1);
    const roadAlpha = easeOutCubic(roadProgress) * ROAD_OPACITY;
    roadLines.forEach(line => {
        line.material.opacity = roadAlpha;
        line.material.needsUpdate = true;
    });

    // --- Directory spheres + file instances: cascade by depth ---
    // Directories: start at 0.2s, 0.15s per depth, 0.4s fade window
    // Files: start at 0.4s, 0.15s per depth, 0.4s fade window
    const dirStart = 0.2, fileStart = 0.4;
    const perDepthDelay = 0.15;
    const fadeWindow = 0.5;

    function walk(node) {
        if (node.isDirectory) {
            // Directory sphere materialize + fade
            const delay = dirStart + node.depth * perDepthDelay;
            const progress = THREE.MathUtils.smoothstep((t - delay) / fadeWindow, 0, 1);
            const alpha = easeOutCubic(Math.min(progress, 1.0));
            node.fadeAlpha = alpha;
            if (node.mesh) {
                node.mesh.material.opacity = alpha;
                node.mesh.material.needsUpdate = true;
            }
            // Files at this directory level fade in after their depth
            node.childFiles.forEach(f => {
                const fDelay = fileStart + f.depth * perDepthDelay;
                const fProgress = THREE.MathUtils.smoothstep((t - fDelay) / fadeWindow, 0, 1);
                f.targetAlpha = Math.min(fProgress, 1.0);
            });
            node.childDirectories.forEach(walk);
        }
    }
    // Handle root-level files
    root.childFiles.forEach(f => {
        const fDelay = fileStart + f.depth * perDepthDelay;
        const fProgress = THREE.MathUtils.smoothstep((t - fDelay) / fadeWindow, 0, 1);
        f.targetAlpha = Math.min(fProgress, 1.0);
    });
    root.childDirectories.forEach(walk);

    // --- Complete: start simulation ---
    if (t >= 1.0) {
        _initialFadeComplete = true;
        simStarted = true;
        // Final: set everything to full opacity
        roadLines.forEach(line => {
            line.material.opacity = ROAD_OPACITY;
            line.material.needsUpdate = true;
        });
        (function finalize(node) {
            node.fadeAlpha = 1;
            if (node.mesh) {
                node.mesh.material.opacity = 1;
                node.mesh.material.needsUpdate = true;
            }
            node.targetAlpha = 1;
            if (node.isDirectory) {
                node.childDirectories.forEach(finalize);
                node.childFiles.forEach(f => { f.targetAlpha = 1; });
            }
        })(root);
        console.log('phource: initial fade complete — simulation starting');
        settleCompleteLayout();
        // Suppress Disney bounce immediately after fade-in: the tree has just
        // settled and the camera continues its existing smooth lerp (via
        // cameraNeedsAutoFit) to the new bounds. No teleport, no bounce.
        _cameraTargetY = null;
        _lastBounceEndTime = performance.now() + BOUNCE_COOLDOWN;
    }
}

// === Main animation loop ===
// Uses setTimeout for reliable frame scheduling (rAF may throttle in
// headless/background browser contexts; in a real browser this can be
// replaced with requestAnimationFrame for smoother 60fps animation)
let _lastFrameTime = 0;
function animate(timestamp) {
    const now = timestamp || performance.now();
    if (_lastFrameTime === 0) _lastFrameTime = now;
    const dt = Math.min((now - _lastFrameTime) / 1000, 0.1);
    _lastFrameTime = now;
    frameCount++;
    dtSum += dt;
    if (simStarted && !isScrubbing && !simPaused) updateSimulation(dt);
    // Fog-lift phase: update mesh positions/scales while fading in, no sim
    if (!_initialFadeComplete) {
        if (root) updateAllMeshes(dt);
        updateInitialFade(dt);
    } else if (root && simStarted) {
        // Normal simulation: update all meshes, beams, and user
        updateAllMeshes(dt);
        updateBeamActions(dt);
        updateUserAvatars(dt);
    }
    updateSelectionHalo();
    if (cameraMode === 'auto' && cameraNeedsAutoFit) {
        // Skip auto-fit if user recently interacted with the camera
        if (performance.now() - lastUserInteraction < AUTO_FIT_COOLDOWN) {
            // Still set the flag so it fires again next frame after cooldown
        } else {
            const bounds = root ? computeSubtreeBounds(root) : null;
            const w = bounds ? (bounds.maxX - bounds.minX || root.calculatedOuterWidth || 100) : (root ? (root.calculatedOuterWidth || 100) : 100);
            const d = bounds ? (bounds.maxZ - bounds.minZ || root.calculatedOuterDepth || 100) : (root ? (root.calculatedOuterDepth || 100) : 100);
            const camDistance = Math.max(w, d) * 0.8;
            const targetY = _cameraTargetY !== null ? _cameraTargetY : camDistance;
            const targetCamY = Math.max(camDistance, targetY);
            // Scene center — for single-branch (origin-centered) this is (0, 0)
            const centerX = bounds ? (bounds.minX + bounds.maxX) / 2 : 0;
            const centerZ = bounds ? (bounds.minZ + bounds.maxZ) / 2 : 0;

            if (_bounceActive) {
                // Disney bounce zoom: damped oscillation toward target with 5% overshoot
                const elapsed = performance.now() - _bounceStartTime;
                const t = Math.min(elapsed / BOUNCE_DURATION, 1.0);
                if (t >= 1.0) {
                    // Bounce complete — settle at latest target (not stale _bounceTargetY)
                    camera.position.x = centerX;
                    camera.position.z = centerZ;
                    camera.position.y = targetCamY;
                    controls.target.set(centerX, 0, centerZ);
                    controls.update();
                    _bounceActive = false;
                    _lastBounceEndTime = performance.now();
                } else {
                    // Damped oscillation: ~2.5 bounces over duration, decaying
                    const decay = Math.exp(-t * 4);
                    const oscillation = Math.cos(t * Math.PI * 2.5);
                    const bounceY = _bounceTargetY + _bounceAmplitude * decay * oscillation;
                    camera.position.x = centerX;
                    camera.position.z = centerZ;
                    camera.position.y = bounceY;
                    controls.target.set(centerX, 0, centerZ);
                    controls.update();
                }
            } else {
                // Normal smooth lerp toward target
                const currentY = camera.position.y;
                camera.position.x = centerX;
                camera.position.z = centerZ;
                // Deadzone: if camera is within 0.2% of target, don't adjust.
                // Prevents jitter from tiny target changes (growth padding
                // decreases ~0.02%/commit) during steady-state animation.
                const moveRatio = Math.abs(targetCamY - currentY) / Math.max(currentY, 1);
                if (moveRatio > 0.002) {
                    const lerpFactor = Math.min(0.15, Math.max(0.08, moveRatio));
                    camera.position.y = currentY + (targetCamY - currentY) * lerpFactor;
                }
                controls.target.set(centerX, 0, centerZ);
                controls.update();
            }

            // Clear flag only when simulation is paused/done and camera converged
            if (simPaused && !_bounceActive) {
                if (Math.abs(camera.position.y - targetCamY) < targetCamY * 0.005) {
                    cameraNeedsAutoFit = false;
                }
            }
        }
    }
    if (controls) controls.update();
    updateTooltip();

    // Update scrubber position to reflect current simulation time
    if (!isScrubbing && scrubberElement && minTimestamp && maxTimestamp) {
        const fraction = (simTime - minTimestamp) / (maxTimestamp - minTimestamp);
        const scrubValue = Math.round(fraction * 1000);
        if (scrubberElement.value != scrubValue) {
            scrubberElement.value = scrubValue;
        }
        if (scrubberDateElement) {
            const displayDate = formatDate(simTime);
            if (scrubberDateElement.textContent !== displayDate) {
                scrubberDateElement.textContent = displayDate;
            }
        }
    }

    stepOrbitalSimulation(dt);
    // Update tooltip every frame so it stays correct when camera
    // orbits (OrbitControls) without mouse movement — raycast needs
    // current camera matrix, not stale one from last onMouseMove
    if (pickableObjects.length > 0) updateTooltip();
    if (renderer && scene && camera) renderer.render(scene, camera);
    gifCaptureTick();

    // Use setTimeout for reliability in headless browsers (rAF is throttled)
    setTimeout(animate, 16);
}

// === Debug bridge ===
window.__phourceDebug = {
    get sceneChildren() { return scene ? scene.children.length : 0; },
    get roadLineCount() { return scene ? scene.children.filter(c => c.userData && c.userData.parent && c.userData.child).length : 0; },
    get cameraInfo() { return camera ? { x: camera.position.x, y: camera.position.y, z: camera.position.z } : null; },
    get bounceState() { return { active: _bounceActive, targetY: _bounceTargetY, amplitude: _bounceAmplitude, startTime: _bounceStartTime, lastPredictY: _lastPredictY, cameraNeedsAutoFit, maxDirDepth: _maxDirDepthRemaining.length ? _maxDirDepthRemaining[Math.min(commitIndex, _maxDirDepthRemaining.length - 1)] : 0 }; },
    get sceneObjects() {
        if (!scene) return [];
        return scene.children.map(c => c.userData ? c.userData.type + ':' + (c.userData.nodeData ? c.userData.nodeData.name : c.userData.userName || '?') : c.type);
    },
    get rendererInfo() { return renderer ? { renderCalls: renderer.info.render.calls, triangles: renderer.info.render.triangles } : null; },
    get overlapCount() {
        if (!root || !forceLayoutNodes || forceLayoutNodes.length < 2) return 0;
        let overlaps = 0;
        const nodes = forceLayoutNodes;
        let maxForceSize = 10;
        for (let i = 0; i < nodes.length; i++) {
            const fs = nodes[i].forceSize || 10;
            if (fs > maxForceSize) maxForceSize = fs;
        }
        const cellSize = maxForceSize + MIN_FILE_GAP + 50;

        // Spatial grid for fast overlap counting
        const grid = new Map();
        for (let i = 0; i < nodes.length; i++) {
            const a = nodes[i];
            if (!a || a === root) continue;
            const cx = Math.floor(a.targetPos.x / cellSize);
            const cz = Math.floor(a.targetPos.z / cellSize);
            const key = cx + ',' + cz;
            let cell = grid.get(key);
            if (!cell) { grid.set(key, []); cell = grid.get(key); }
            cell.push(i);
        }

        for (let i = 0; i < nodes.length; i++) {
            const a = nodes[i];
            if (!a || a === root) continue;
            const aSize = a.forceSize || 10;
            const cx = Math.floor(a.targetPos.x / cellSize);
            const cz = Math.floor(a.targetPos.z / cellSize);
            for (let gx = -1; gx <= 1; gx++) {
                for (let gz = -1; gz <= 1; gz++) {
                    const key = (cx + gx) + ',' + (cz + gz);
                    const cell = grid.get(key);
                    if (!cell) continue;
                    for (let k = 0; k < cell.length; k++) {
                        const j = cell[k];
                        if (j <= i) continue;
                        const b = nodes[j];
                        if (!b || b === root) continue;
                        const bSize = b.forceSize || 10;
                        const dx = b.targetPos.x - a.targetPos.x;
                        const dz = b.targetPos.z - a.targetPos.z;
                        const distSq = dx * dx + dz * dz;
                        const minDist = (aSize + bSize) / 2 + MIN_FILE_GAP;
                        if (distSq < (minDist - 1) * (minDist - 1)) overlaps++;
                    }
                }
            }
        }
        return overlaps;
    },
    get cameraPos() { return camera ? Array.from(camera.position) : null; },
    get userPos() {
        if (!users || users.size === 0) return null;
        const u = users.values().next().value;
        return u ? [Math.round(u.pos.x), Math.round(u.pos.y), Math.round(u.pos.z)] : null;
    },
    get controlTarget() { return controls ? Array.from(controls.target) : null; },
    get simState() { return { simStarted, simTime, commitIndex, fileMapSize: fileMap.size, usersSize: users.size, beamCount: beamActions.length, maxCommitCount, dtSum, frameCount, isScrubbing, simPaused, minTs: minTimestamp, maxTs: maxTimestamp, loadedBranches, primaryBranch }; },
    get locChart() { return { canvasPresent: !!document.getElementById('loc-chart'), canvasWidth: locChartCanvas ? locChartCanvas.width : 0, canvasHeight: locChartCanvas ? locChartCanvas.height : 0, points: locSeries.length, maxLoc: locSeriesMax, currentTotal: currentTotalLoc(), commitIndex, simTime, instanceCapacity: fileInstanceCapacity, hover: locHover, playbackSpeed, batchByDay, first: locSeries[0] || null, last: locSeries[locSeries.length - 1] || null }; },
    statsSummary: function() { return { files: perFileStats.size, authors: perAuthorStats.size, topAuthors: topAuthors.slice(0, 3).map(a => a.name + ':' + a.commits), topChurned: topChurnedFiles.slice(0, 3).map(f => f.path + ':' + f.commits), focusAuthor, selected: selectedNode ? (selectedNode.fullPath || selectedNode.name) : null, recording: !!(mediaRecorder && mediaRecorder.state === 'recording') }; },
    selectPath: function(p) { return selectFileByPath(p); },
    setFocus: function(n) { setFocusAuthor(n); return focusAuthor; },
    setSpeed: function(s) { playbackSpeed = s; const sel = document.getElementById('speed-select'); if (sel) sel.value = String(s); return playbackSpeed; },
    setDayBatch: function(b) { batchByDay = !!b; const cb = document.getElementById('day-batch-checkbox'); if (cb) cb.checked = batchByDay; return batchByDay; },
    setCameraMode: function(m) { return setCameraMode(m); },
    get cameraMode() { return cameraMode; },
    get beamPool() { return { active: beamActions.length, pooled: beamPool.length, created: beamPoolCreated, skipped: beamPoolSkipped, maxActive: MAX_ACTIVE_BEAMS }; },
    captureFrame: function() { if (!renderer || !scene || !camera) return null; renderer.render(scene, camera); return renderer.domElement.toDataURL('image/jpeg', 0.75); },
    get gifState() { return { capturing: !!gifCapture, frames: gifCapture ? gifCapture.frames.length : 0, lastBytes: lastGifBytes }; },
    get rootDims() { return root ? { w: root.calculatedOuterWidth, d: root.calculatedOuterDepth } : null; },
    get userDebug() {
        if (!users || users.size === 0) return null;
        const u = users.values().next().value;
        if (!u) return null;
        const actions = u.actions || [];
        let fileSumX = 0, fileSumZ = 0, validCount = 0;
        let minBatchTs = Infinity, maxBatchTs = -Infinity;
        for (const a of actions) {
            if (a.batchTs < minBatchTs) minBatchTs = a.batchTs;
            if (a.batchTs > maxBatchTs) maxBatchTs = a.batchTs;
            if (a.fileNode && a.fileNode.targetPos) {
                fileSumX += a.fileNode.targetPos.x;
                fileSumZ += a.fileNode.targetPos.z;
                validCount++;
            }
        }
        return {
            actionCount: actions.length,
            validFileCount: validCount,
            fileAvgX: Math.round(fileSumX / Math.max(validCount, 1)),
            fileAvgZ: Math.round(fileSumZ / Math.max(validCount, 1)),
            midpointX: Math.round(fileSumX / Math.max(validCount, 1) / 2),
            midpointZ: Math.round(fileSumZ / Math.max(validCount, 1) / 2),
            userX: Math.round(u.pos.x),
            userZ: Math.round(u.pos.z),
            batchTsRange: minBatchTs + '-' + maxBatchTs,
        };
    },
    repositionCamera: function() {
        if (!root || !camera || !controls) return;
        const bounds = computeSubtreeBounds(root);
        const w = (bounds.maxX - bounds.minX) || root.calculatedOuterWidth || 100;
        const d = (bounds.maxZ - bounds.minZ) || root.calculatedOuterDepth || 100;
        const camDistance = Math.max(w, d) * 0.8;
        const centerX = (bounds.minX + bounds.maxX) / 2;
        const centerZ = (bounds.minZ + bounds.maxZ) / 2;
        // Top-down view: camera directly above looking straight down
        camera.position.set(centerX, camDistance, centerZ);
        controls.target.set(centerX, 0, centerZ);
        controls.update();
    },
    scrubToTime: function(timestamp) {
        resetToTime(timestamp);
    },
    scrubToFraction: function(fraction) {
        const ts = minTimestamp + (maxTimestamp - minTimestamp) * fraction;
        resetToTime(ts);
        return ts;
    },
    get forceCooling() { return forceCooling; },
    get forceSimRunning() { return forceSimRunning; },
    get initialFadeComplete() { return _initialFadeComplete; },
    resolveAllOverlaps: function(passes) {
        for (let i = 0; i < (passes || 100); i++) resolveOverlaps();
        return window.__phourceDebug.overlapCount;
    },
    stepPhysics: function(passes) {
        forceCooling = 1.0;
        for (let i = 0; i < (passes || 1); i++) stepForceLayout();
        return window.__phourceDebug.overlapCount;
    },
    settle: function() {
        settleCompleteLayout();
        return true;
    },
    beamDebug: function() {
        var result = { total: beamActions.length, beams: [] };
        for (var i = 0; i < Math.min(10, beamActions.length); i++) {
            var ba = beamActions[i];
            var info = {
                progress: Math.round(ba.progress * 100) / 100,
                actionType: ba.actionType,
                fileName: ba.file.name,
                fullPath: ba.file.fullPath || ba.file.name,
                hasPathNodes: !!ba.pathNodes,
                pathNodeCount: ba.pathNodes ? ba.pathNodes.length : 0,
                hasGlowSphere: !!ba.glowSphere,
                beamOffset: ba.beamOffset ? [Math.round(ba.beamOffset.x), Math.round(ba.beamOffset.y), Math.round(ba.beamOffset.z)] : null,
                beamIdx: ba.beamIdx !== undefined ? ba.beamIdx : 'N/A',
            };
            result.beams.push(info);
        }
        // Count action types
        var typeCounts = {};
        for (var i = 0; i < beamActions.length; i++) {
            var t = beamActions[i].actionType;
            typeCounts[t] = (typeCounts[t] || 0) + 1;
        }
        result.typeCounts = typeCounts;
        return JSON.stringify(result);
    },
    get overlapDebug() {
        if (!root || !forceLayoutNodes || forceLayoutNodes.length < 2) return { nodes: 0 };
        const nodes = forceLayoutNodes;
        let maxForceSize = 10;
        for (let i = 0; i < nodes.length; i++) {
            const fs = nodes[i].forceSize || 10;
            if (fs > maxForceSize) maxForceSize = fs;
        }
        const cellSize = maxForceSize + MIN_FILE_GAP + 50;

        // Spatial grid for fast overlap counting
        const grid = new Map();
        for (let i = 0; i < nodes.length; i++) {
            const a = nodes[i];
            if (!a || a === root) continue;
            const cx = Math.floor(a.targetPos.x / cellSize);
            const cz = Math.floor(a.targetPos.z / cellSize);
            const key = cx + ',' + cz;
            let cell = grid.get(key);
            if (!cell) { grid.set(key, []); cell = grid.get(key); }
            cell.push(i);
        }

        let totalChecked = 0, totalOverlapping = 0;
        let maxOverlap = 0;
        let sampleOverlaps = [];
        for (let i = 0; i < nodes.length; i++) {
            const a = nodes[i];
            if (!a || a === root) continue;
            const aSize = a.forceSize || 10;
            const cx = Math.floor(a.targetPos.x / cellSize);
            const cz = Math.floor(a.targetPos.z / cellSize);
            for (let gx = -1; gx <= 1; gx++) {
                for (let gz = -1; gz <= 1; gz++) {
                    const key = (cx + gx) + ',' + (cz + gz);
                    const cell = grid.get(key);
                    if (!cell) continue;
                    for (let k = 0; k < cell.length; k++) {
                        const j = cell[k];
                        if (j <= i) continue;
                        const b = nodes[j];
                        if (!b || b === root) continue;
                        const bSize = b.forceSize || 10;
                        const dx = b.targetPos.x - a.targetPos.x;
                        const dz = b.targetPos.z - a.targetPos.z;
                        const distSq = dx * dx + dz * dz;
                        totalChecked++;
                        const minDist = (aSize + bSize) / 2 + MIN_FILE_GAP;
                        if (distSq < (minDist - 1) * (minDist - 1)) {
                            totalOverlapping++;
                            const dist = Math.sqrt(distSq) || 0.01;
                            const overlap = minDist - dist;
                            if (overlap > maxOverlap) maxOverlap = overlap;
                            if (sampleOverlaps.length < 5) {
                                sampleOverlaps.push({
                                    a: a.name, aSize: aSize, aType: a.isDirectory ? 'dir' : 'file',
                                    b: b.name, bSize: bSize, bType: b.isDirectory ? 'dir' : 'file',
                                    dist: dist.toFixed(2), minDist: minDist.toFixed(2), overlap: overlap.toFixed(2)
                                });
                            }
                        }
                    }
                }
            }
        }
        return { nodes: nodes.length, maxForceSize, cellSize, totalChecked, totalOverlapping, maxOverlap, sampleOverlaps };
    },
    get fileColorInfo() {
        if (!fileInstancedMesh) return { exists: false, instanceCount: 0 };
        const ic = fileInstancedMesh.instanceColor;
        if (!ic || !ic.array) return { exists: fileInstancedMesh, instanceCount: fileInstanceCount, hasInstanceColor: false };
        const samples = [];
        for (let i = 0; i < Math.min(5, fileInstanceCount); i++) {
            const n = fileInstanceNodes[i];
            if (n) {
                const j = i * 3;
                samples.push({
                    instanceId: i,
                    r: ic.array[j], g: ic.array[j+1], b: ic.array[j+2],
                    nodeName: n.name,
                    heat: n.heat,
                    colourHex: n.colourHex || '',
                    forceSize: n.forceSize
                });
            }
        }
        return { instanceCount: fileInstanceCount, hasInstanceColor: true, samples };
    },
    checkOrphanedFiles: function() {
        if (!fileMap) return { total: 0, orphaned: [] };
        const orphaned = [];
        for (const [path, f] of fileMap.entries()) {
            if (!f.parentDir || !f.parentDir.targetPos || !f.targetPos) continue;
            if (f.pendingRemoval) continue;
            const dx = f.targetPos.x - f.parentDir.targetPos.x;
            const dz = f.targetPos.z - f.parentDir.targetPos.z;
            const dist = Math.sqrt(dx*dx + dz*dz);
            const expectedDist = (f.parentDir.forceSize || 50) + (f.forceSize || 10) + 20;
            if (dist > expectedDist * 3) {
                orphaned.push({
                    path,
                    dist: Math.round(dist),
                    expected: Math.round(expectedDist),
                    targetPos: [Math.round(f.targetPos.x), Math.round(f.targetPos.z)],
                    parentDir: f.parentDir.name,
                    parentPos: [Math.round(f.parentDir.targetPos.x), Math.round(f.parentDir.targetPos.z)],
                    depth: f.parentDir.depth
                });
            }
        }
        return { total: fileMap.size, orphanedCount: orphaned.length, orphaned };
    },
    checkStaleInstances: function() {
        // Check for mesh instances that are visible but not in fileMap
        if (!fileInstancedMesh || !fileMap) return { activeFiles: 0, totalInstances: 0, staleCount: 0 };
        let staleCount = 0;
        const staleFiles = [];
        for (let i = 0; i < fileInstanceCount; i++) {
            const node = fileInstanceNodes[i];
            if (node && node.fullPath) {
                // Check if this instance's file is still active in fileMap
                const fm = fileMap.get(node.fullPath);
                if (!fm || fm.instanceId !== i) {
                    staleCount++;
                    staleFiles.push({ instanceId: i, path: node.fullPath, instanceIdInNode: node.instanceId, fileMapHas: !!fm });
                }
            }
        }
        return { activeFiles: fileMap.size, totalInstances: fileInstanceCount, staleCount, staleFiles };
    },
    get radialDistribution() {
        if (!root) return null;
        const distribution = [];
        (function walk(node) {
            if (!node) return;
            const r = node.targetPos ? Math.sqrt(node.targetPos.x * node.targetPos.x + node.targetPos.z * node.targetPos.z) : 0;
            distribution.push({ name: node.name, depth: node.depth || 0, radius: Math.round(r), isDir: node.isDirectory || false });
            if (node.isDirectory) {
                node.childDirectories.forEach(walk);
                node.childFiles.forEach(walk);
            }
        })(root);
        return distribution.sort((a, b) => b.radius - a.radius);
    },
    get fileMaterialInfo() {
        if (!fileInstancedMesh) return { exists: false };
        const mat = fileInstancedMesh.material;
        return {
            exists: true,
            type: mat.type,
            vertexColors: mat.vertexColors,
            color: mat.color ? '#' + mat.color.getHexString() : null,
            hasInstanceColor: !!fileInstancedMesh.instanceColor,
            instanceCount: fileInstanceCount,
            renderCalls: renderer ? renderer.info.render.calls : 0,
            triangles: renderer ? renderer.info.render.triangles : 0,
        };
    },
};

init();
