// gifenc.js — minimal dependency-free GIF89a encoder.
//
// encodeGif(frames, width, height, delayCs) -> Uint8Array
//   frames: [{ data: Uint8ClampedArray (RGBA, width*height*4) }]
//
// Pipeline: sample a 32,768-bin (15-bit RGB) histogram across all frames,
// median-cut the populated bins to a single global palette (<=256 colors),
// precompute bin->palette-index nearest-color mapping (fast per-pixel
// lookup), then LZW-compress each frame's index stream. Animation loops
// forever (NETSCAPE2.0). Alpha is ignored (frames are opaque renders).

function binColor(bin) {
    const r5 = (bin >> 10) & 31, g5 = (bin >> 5) & 31, b5 = bin & 31;
    return [(r5 << 3) | (r5 >> 2), (g5 << 3) | (g5 >> 2), (b5 << 3) | (b5 >> 2)];
}

function buildPalette(frames) {
    const hist = new Uint32Array(32768);
    let totalPx = 0;
    for (const f of frames) totalPx += f.data.length >> 2;
    const stride = totalPx > 400000 ? 7 : 1;
    let px = 0;
    for (const f of frames) {
        const d = f.data;
        for (let i = 0; i < d.length; i += 4) {
            if ((px++ % stride) === 0) {
                const bin = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
                hist[bin]++;
            }
        }
    }
    let bins = [];
    for (let b = 0; b < 32768; b++) {
        if (hist[b]) bins.push({ bin: b, count: hist[b], rgb: binColor(b) });
    }
    if (bins.length === 0) bins = [{ bin: 0, count: 1, rgb: [0, 0, 0] }];

    // Median cut over populated bins, weighted by pixel count.
    let boxes = [bins];
    while (boxes.length < 256) {
        // Pick the box with the largest channel range (ties: population).
        let bestIdx = -1, bestRange = -1, bestPop = -1, bestCh = 0;
        for (let bi = 0; bi < boxes.length; bi++) {
            const box = boxes[bi];
            if (box.length < 2) continue;
            let pop = 0;
            const mn = [255, 255, 255], mx = [0, 0, 0];
            for (const it of box) {
                pop += it.count;
                for (let c = 0; c < 3; c++) {
                    if (it.rgb[c] < mn[c]) mn[c] = it.rgb[c];
                    if (it.rgb[c] > mx[c]) mx[c] = it.rgb[c];
                }
            }
            for (let c = 0; c < 3; c++) {
                const range = mx[c] - mn[c];
                if (range > bestRange || (range === bestRange && pop > bestPop)) {
                    bestRange = range; bestPop = pop; bestIdx = bi; bestCh = c;
                }
            }
        }
        if (bestIdx < 0 || bestRange <= 0) break;
        const box = boxes.splice(bestIdx, 1)[0];
        box.sort((a, b) => a.rgb[bestCh] - b.rgb[bestCh]);
        const half = box.reduce((s, it) => s + it.count, 0) / 2;
        let acc = 0, split = 0;
        for (let i = 0; i < box.length - 1; i++) {
            acc += box[i].count;
            if (acc >= half) { split = i + 1; break; }
        }
        if (split <= 0) split = box.length >> 1;
        boxes.push(box.slice(0, split), box.slice(split));
    }

    return boxes.map((box) => {
        let r = 0, g = 0, b = 0, w = 0;
        for (const it of box) {
            r += it.rgb[0] * it.count;
            g += it.rgb[1] * it.count;
            b += it.rgb[2] * it.count;
            w += it.count;
        }
        return [Math.round(r / w), Math.round(g / w), Math.round(b / w)];
    });
}

function buildBinIndexMap(palette) {
    const map = new Uint16Array(32768);
    for (let bin = 0; bin < 32768; bin++) {
        const [r, g, b] = binColor(bin);
        let best = 0, bestDist = Infinity;
        for (let i = 0; i < palette.length; i++) {
            const dr = r - palette[i][0], dg = g - palette[i][1], db = b - palette[i][2];
            const dist = dr * dr + dg * dg + db * db;
            if (dist < bestDist) { bestDist = dist; best = i; if (dist === 0) break; }
        }
        map[bin] = best;
    }
    return map;
}

function lzwEncode(indices, minCodeSize) {
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    const out = [];
    let bitBuffer = 0, bitCount = 0;
    let codeSize = minCodeSize + 1;
    let nextCode = eoiCode + 1;
    const dict = new Map();

    const emit = (code) => {
        bitBuffer |= code << bitCount;
        bitCount += codeSize;
        while (bitCount >= 8) {
            out.push(bitBuffer & 255);
            bitBuffer >>= 8;
            bitCount -= 8;
        }
    };
    const resetDict = () => {
        dict.clear();
        nextCode = eoiCode + 1;
        codeSize = minCodeSize + 1;
    };

    emit(clearCode);
    if (indices.length === 0) {
        emit(eoiCode);
    } else {
        let prev = indices[0];
        for (let i = 1; i < indices.length; i++) {
            const px = indices[i];
            const key = prev * 256 + px;
            const existing = dict.get(key);
            if (existing !== undefined) {
                prev = existing;
            } else {
                emit(prev);
                dict.set(key, nextCode++);
                // Grow code size when the assigned code reaches 1<<codeSize
                // (the decoder, one entry behind, grows in lockstep when
                // its next free code reaches 1<<codeSize).
                if (nextCode - 1 >= (1 << codeSize) && codeSize < 12) codeSize++;
                if (nextCode > 4094) {
                    emit(clearCode);
                    resetDict();
                }
                prev = px;
            }
        }
        emit(prev);
        emit(eoiCode);
    }
    if (bitCount > 0) out.push(bitBuffer & 255);
    return out;
}

export function encodeGif(frames, width, height, delayCs) {
    const palette = buildPalette(frames);
    const binMap = buildBinIndexMap(palette);
    // Pad palette to a power of two (min 2) for the Global Color Table.
    let gctSize = 2;
    while (gctSize < palette.length) gctSize <<= 1;
    const gctBits = Math.round(Math.log2(gctSize)) - 1;

    const bytes = [];
    const pushStr = (s) => { for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i)); };
    const push16 = (v) => { bytes.push(v & 255, (v >> 8) & 255); };

    pushStr('GIF89a');
    push16(width);
    push16(height);
    bytes.push(0x80 | (7 << 4) | gctBits, 0, 0); // GCT present, 8-bit color res, bg=0, aspect=0
    for (let i = 0; i < gctSize; i++) {
        const c = palette[i] || [0, 0, 0];
        bytes.push(c[0], c[1], c[2]);
    }
    // NETSCAPE2.0 looping extension (loop forever).
    bytes.push(0x21, 0xFF, 0x0B);
    pushStr('NETSCAPE2.0');
    bytes.push(0x03, 0x01, 0x00, 0x00, 0x00);

    const minCodeSize = Math.max(2, gctBits + 1);
    for (const frame of frames) {
        // Graphic Control Extension.
        bytes.push(0x21, 0xF9, 0x04, 0x00);
        push16(delayCs);
        bytes.push(0x00, 0x00);
        // Image Descriptor (full frame, global palette).
        bytes.push(0x2C);
        push16(0); push16(0); push16(width); push16(height);
        bytes.push(0x00);
        bytes.push(minCodeSize);

        const d = frame.data;
        const indices = new Uint16Array(width * height);
        for (let p = 0, i = 0; p < indices.length; p++, i += 4) {
            const bin = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
            indices[p] = binMap[bin];
        }
        const compressed = lzwEncode(indices, minCodeSize);
        for (let off = 0; off < compressed.length; off += 255) {
            const chunk = compressed.slice(off, off + 255);
            bytes.push(chunk.length);
            for (const b of chunk) bytes.push(b);
        }
        bytes.push(0x00); // block terminator
    }
    bytes.push(0x3B); // trailer
    return new Uint8Array(bytes);
}
