const zlib = require('zlib');

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode 8-bit RGB/RGBA/Grayscale/GA PNG buffer using Node built-in zlib */
function decodePng(buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buffer.subarray(0, 8).equals(sig)) {
    throw new Error('Invalid PNG signature');
  }

  let offset = 8;
  let width = 0, height = 0, bitDepth = 8, colorType = 6;
  const idatChunks = [];

  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8) {
    throw new Error(`Unsupported PNG bitDepth=${bitDepth}`);
  }

  const bppMap = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) throw new Error(`Unsupported PNG colorType=${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const pixels = Buffer.alloc(width * height * 4);
  const prevRow = Buffer.alloc(stride);
  const curRow = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filterType = raw[rowStart];

    for (let x = 0; x < stride; x++) {
      const byte = raw[rowStart + 1 + x];
      const a = x >= bpp ? curRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;

      if (filterType === 0) curRow[x] = byte;
      else if (filterType === 1) curRow[x] = (byte + a) & 0xff;
      else if (filterType === 2) curRow[x] = (byte + b) & 0xff;
      else if (filterType === 3) curRow[x] = (byte + ((a + b) >> 1)) & 0xff;
      else if (filterType === 4) curRow[x] = (byte + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter=${filterType}`);
    }

    for (let x = 0; x < width; x++) {
      const outIdx = (y * width + x) * 4;
      const inIdx = x * bpp;
      if (colorType === 6) {
        pixels[outIdx] = curRow[inIdx];
        pixels[outIdx + 1] = curRow[inIdx + 1];
        pixels[outIdx + 2] = curRow[inIdx + 2];
        pixels[outIdx + 3] = curRow[inIdx + 3];
      } else if (colorType === 2) {
        pixels[outIdx] = curRow[inIdx];
        pixels[outIdx + 1] = curRow[inIdx + 1];
        pixels[outIdx + 2] = curRow[inIdx + 2];
        pixels[outIdx + 3] = 255;
      } else if (colorType === 4) {
        pixels[outIdx] = pixels[outIdx + 1] = pixels[outIdx + 2] = curRow[inIdx];
        pixels[outIdx + 3] = curRow[inIdx + 1];
      } else {
        pixels[outIdx] = pixels[outIdx + 1] = pixels[outIdx + 2] = curRow[inIdx];
        pixels[outIdx + 3] = 255;
      }
    }
    curRow.copy(prevRow);
  }

  return { width, height, pixels };
}

/** Compare two PNG buffers (global + optional per-node region MAE / match ratio) */
function comparePngBuffers(bufA, bufB, { regions = [], channelTol = 28, dpr = 1 } = {}) {
  const imgA = decodePng(bufA);
  const imgB = decodePng(bufB);
  const w = Math.min(imgA.width, imgB.width);
  const h = Math.min(imgA.height, imgB.height);

  function evalRect(rx, ry, rw, rh) {
    const x0 = Math.max(0, Math.floor(rx));
    const y0 = Math.max(0, Math.floor(ry));
    const x1 = Math.min(w, Math.ceil(rx + rw));
    const y1 = Math.min(h, Math.ceil(ry + rh));
    let count = 0;
    let matched = 0;
    let maeSum = 0;

    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idxA = (y * imgA.width + x) * 4;
        const idxB = (y * imgB.width + x) * 4;
        const aA = imgA.pixels[idxA + 3] / 255;
        const aB = imgB.pixels[idxB + 3] / 255;
        const dr = Math.abs(imgA.pixels[idxA] * aA - imgB.pixels[idxB] * aB);
        const dg = Math.abs(imgA.pixels[idxA + 1] * aA - imgB.pixels[idxB + 1] * aB);
        const db = Math.abs(imgA.pixels[idxA + 2] * aA - imgB.pixels[idxB + 2] * aB);
        const da = Math.abs(imgA.pixels[idxA + 3] - imgB.pixels[idxB + 3]);
        const maxDiff = Math.max(dr, dg, db, da);
        maeSum += (dr + dg + db + da) / (4 * 255);
        if (maxDiff <= channelTol) matched++;
        count++;
      }
    }

    return {
      pixelCount: count,
      matchRatio: count > 0 ? Number((matched / count).toFixed(4)) : 1,
      mae: count > 0 ? Number((maeSum / count).toFixed(4)) : 0
    };
  }

  const global = evalRect(0, 0, w, h);
  const regionResults = regions.map(reg => ({
    id: reg.id,
    ...evalRect(reg.x * dpr, reg.y * dpr, reg.width * dpr, reg.height * dpr)
  }));

  return {
    dimensions: { a: { width: imgA.width, height: imgA.height }, b: { width: imgB.width, height: imgB.height } },
    global,
    regions: regionResults
  };
}

module.exports = {
  decodePng,
  comparePngBuffers
};
