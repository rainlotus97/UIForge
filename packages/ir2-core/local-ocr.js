const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

let cachedPaddleOcrPromise = null;

/**
 * Pure-JS PNG RGBA decoder (zero C++/sharp native dependencies, cross-platform).
 */
function decodePngRgba(buf) {
  if (!buf || buf.length < 24 || buf[0] !== 0x89 || buf[1] !== 0x50) {
    throw new Error('Invalid PNG buffer');
  }
  let pos = 8;
  let w = 0;
  let h = 0;
  let colorType = 6;
  const idats = [];

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const chunk = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = chunk.readUInt32BE(0);
      h = chunk.readUInt32BE(4);
      colorType = chunk[9];
    } else if (type === 'IDAT') {
      idats.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  const raw = zlib.inflateSync(Buffer.concat(idats));
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = w * ch;
  const recon = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[srcOff + x];
      const a = x >= ch ? recon[dstOff + x - ch] : 0;
      const b = y > 0 ? recon[dstOff - stride + x] : 0;
      const c = x >= ch && y > 0 ? recon[dstOff - stride + x - ch] : 0;
      let r = val;
      if (f === 1) r = (val + a) & 0xff;
      else if (f === 2) r = (val + b) & 0xff;
      else if (f === 3) r = (val + ((a + b) >> 1)) & 0xff;
      else if (f === 4) r = (val + paeth(a, b, c)) & 0xff;
      recon[dstOff + x] = r;
    }
  }

  if (ch === 4) return { data: new Uint8ClampedArray(recon), width: w, height: h };
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    if (ch === 3) {
      rgba[i * 4] = recon[i * 3];
      rgba[i * 4 + 1] = recon[i * 3 + 1];
      rgba[i * 4 + 2] = recon[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    } else if (ch === 2) {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = recon[i * 2];
      rgba[i * 4 + 3] = recon[i * 2 + 1];
    } else {
      rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = recon[i];
      rgba[i * 4 + 3] = 255;
    }
  }
  return { data: rgba, width: w, height: h };
}

/**
 * Initialize cross-platform pure-WASM PaddleOCR (PP-OCRv4) singleton.
 * Runs identically on macOS, Linux, and Windows with zero native binary compilation.
 */
async function getPaddleOcr() {
  if (cachedPaddleOcrPromise) return cachedPaddleOcrPromise;

  cachedPaddleOcrPromise = (async () => {
    const { default: Ocr, registerBackend, ImageRawBase, FileUtilsBase } = await import('@gutenye/ocr-common');
    const { splitIntoLineImages } = await import('@gutenye/ocr-common/splitIntoLineImages');
    const { default: defaultModels } = await import('@gutenye/ocr-models/node');
    const ort = await import('onnxruntime-web');

    class PureImageRaw extends ImageRawBase {
      async resize({ width, height }) {
        const nw = width || Math.max(1, Math.round((this.width / this.height) * height));
        const nh = height || Math.max(1, Math.round((this.height / this.width) * width));
        const out = new Uint8ClampedArray(nw * nh * 4);
        const sx = this.width / nw;
        const sy = this.height / nh;
        for (let y = 0; y < nh; y++) {
          const gy = Math.min(this.height - 1, Math.max(0, y * sy));
          const y0 = Math.floor(gy);
          const y1 = Math.min(this.height - 1, y0 + 1);
          const dy = gy - y0;
          for (let x = 0; x < nw; x++) {
            const gx = Math.min(this.width - 1, Math.max(0, x * sx));
            const x0 = Math.floor(gx);
            const x1 = Math.min(this.width - 1, x0 + 1);
            const dx = gx - x0;
            const i00 = (y0 * this.width + x0) * 4;
            const i10 = (y0 * this.width + x1) * 4;
            const i01 = (y1 * this.width + x0) * 4;
            const i11 = (y1 * this.width + x1) * 4;
            const d = (y * nw + x) * 4;
            for (let c = 0; c < 4; c++) {
              const v0 = this.data[i00 + c] * (1 - dx) + this.data[i10 + c] * dx;
              const v1 = this.data[i01 + c] * (1 - dx) + this.data[i11 + c] * dx;
              out[d + c] = Math.round(v0 * (1 - dy) + v1 * dy);
            }
          }
        }
        return new PureImageRaw({ data: out, width: nw, height: nh });
      }
    }

    class NodeFileUtils extends FileUtilsBase {
      static async read(p) {
        return fs.readFileSync(p, 'utf8');
      }
    }

    function findInkBounds(imgRaw) {
      const { data, width, height } = imgRaw;
      let minX = width, minY = height, maxX = -1, maxY = -1;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          if (data[i] < 240 || data[i + 1] < 240 || data[i + 2] < 240) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < minX || maxY < minY) return null;
      return { minX, minY, maxX, maxY };
    }

    function cropImageRaw(imgRaw, x0, y0, w, h) {
      const out = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        const srcOff = ((y0 + y) * imgRaw.width + x0) * 4;
        const dstOff = y * w * 4;
        out.set(imgRaw.data.subarray(srcOff, srcOff + w * 4), dstOff);
      }
      return new PureImageRaw({ data: out, width: w, height: h });
    }

    async function smartSplitIntoLineImages(outputImage, inputImage) {
      const detected = await splitIntoLineImages(outputImage, inputImage);
      // For single-line glyph crops (<= 96px tall) where DBNet confirmed 1 text line,
      // expand the detected box to the full non-white ink bounds so edge CJK glyphs
      // (e.g. "艉" in "艉灯", "舷" in "左舷灯") are never clipped by DBNet.
      if (inputImage.height <= 96 && detected && detected.length === 1) {
        const ink = findInkBounds(inputImage);
        if (ink) {
          const padX = 10;
          const padY = 6;
          const x0 = Math.max(0, ink.minX - padX);
          const y0 = Math.max(0, ink.minY - padY);
          const x1 = Math.min(inputImage.width, ink.maxX + 1 + padX);
          const y1 = Math.min(inputImage.height, ink.maxY + 1 + padY);
          const cw = Math.max(1, x1 - x0);
          const ch = Math.max(1, y1 - y0);
          return [{
            image: cropImageRaw(inputImage, x0, y0, cw, ch),
            box: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
          }];
        }
      }
      return detected;
    }

    registerBackend({
      FileUtils: NodeFileUtils,
      ImageRaw: PureImageRaw,
      InferenceSession: ort.InferenceSession,
      splitIntoLineImages: smartSplitIntoLineImages,
      defaultModels
    });

    const ocr = await Ocr.create();
    return { ocr, PureImageRaw };
  })().catch((err) => {
    cachedPaddleOcrPromise = null;
    throw err;
  });

  return cachedPaddleOcrPromise;
}

const WIN_OCR_PS_SCRIPT = `
param([string]$Dir, [string]$LangTag, [string]$OutJsonPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null

function Await($op, $type) {
  $m = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq "AsTask" -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 } |
    Select-Object -First 1
  $gm = $m.MakeGenericMethod($type)
  $task = $gm.Invoke($null, @($op))
  $task.Wait()
  return $task.Result
}

$lang = [Windows.Globalization.Language]::new($LangTag)
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) {
  [System.IO.File]::WriteAllText($OutJsonPath, '{}', (New-Object System.Text.UTF8Encoding($false)))
  exit 0
}
$resMap = @{}
Get-ChildItem -Path $Dir -Filter *.png | ForEach-Object {
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($_.FullName)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  try {
    $dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $ocr = Await ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
    $lines = @($ocr.Lines | ForEach-Object {
      $words = @($_.Words | ForEach-Object {
        @{ text = $_.Text; x = $_.BoundingRect.X; y = $_.BoundingRect.Y; w = $_.BoundingRect.Width; h = $_.BoundingRect.Height }
      })
      @{ text = $_.Text; words = $words }
    })
    $resMap[$_.BaseName] = $lines
  } finally {
    $stream.Dispose()
  }
}
$jsonStr = ConvertTo-Json -InputObject $resMap -Depth 6 -Compress
if (-not $jsonStr) { $jsonStr = '{}' }
[System.IO.File]::WriteAllText($OutJsonPath, $jsonStr, (New-Object System.Text.UTF8Encoding($false)))
`.trim();

/**
 * Clean OCR quirks (inter-CJK spaces, middle-dot decimal points, fullwidth percent, optional anchor stripping).
 */
function cleanRecognizedText(rawLines, minWordX = 0) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return '';
  const lineTexts = [];

  for (const line of rawLines) {
    if (typeof line === 'string') {
      lineTexts.push(line);
      continue;
    }
    const words = Array.isArray(line?.words)
      ? line.words
      : (line?.words ? [line.words] : []);
    if (words.length > 0) {
      const kept = words
        .filter(w => w && w.text && (w.x + w.w * 0.5) >= minWordX)
        .map(w => String(w.text));
      if (kept.length > 0) lineTexts.push(kept.join(' '));
    } else if (line?.text) {
      let txt = String(line.text);
      if (minWordX > 0 && Array.isArray(line.box) && line.box.length >= 2) {
        const boxLeft = line.box[0][0];
        if (boxLeft < minWordX) {
          txt = txt.replace(/^内容[\s:：·]*/, '');
        }
      }
      if (txt.trim()) lineTexts.push(txt);
    }
  }

  let s = lineTexts.join('\n').trim();
  if (!s) return '';

  const cjk = '\\u4e00-\\u9fff';
  s = s.replace(new RegExp(`([${cjk}])\\s+(?=[${cjk}A-Za-z0-9.%°+-])`, 'g'), '$1');
  s = s.replace(new RegExp(`([A-Za-z0-9.%°+-])\\s+(?=[${cjk}])`, 'g'), '$1');
  s = s.replace(/(\d)\s*[·•‧．。]\s*(\d)/g, '$1.$2');
  s = s.replace(/％/g, '%').replace(/\s+%/g, ' %');
  s = s.replace(/[ \t]{2,}/g, ' ').trim();
  return s;
}

function reconcileContextualTokens(textMap) {
  const vals = Object.values(textMap);
  const hasDecimalMetric = vals.some(v => /^\d+\.\d+\s*(?:%|km|nm|kw|mw|v|a|°)?$/i.test(v));
  for (const [id, val] of Object.entries(textMap)) {
    if (/^[A-Z]I$/.test(val)) {
      const prefix = val[0];
      const hasNumericSibling = vals.some(other => other !== val && new RegExp(`^${prefix}\\d$`).test(other));
      if (hasNumericSibling) {
        textMap[id] = `${prefix}1`;
        continue;
      }
    }
    if (hasDecimalMetric) {
      const decDrop = val.match(/^(\d{1,4})\s+(\d{1,2})(\s*(?:%|km|nm|kw|mw|v|a|kn|°))$/i);
      if (decDrop) {
        textMap[id] = `${decDrop[1]}.${decDrop[2]}${decDrop[3]}`;
      }
    }
  }
  return textMap;
}

async function recognizeWithWindowsFallback(items, langTag = 'zh-Hans-CN') {
  if (process.platform !== 'win32') return { texts: {}, supported: false, engine: 'none' };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ir2-ocr-'));
  try {
    const metaById = new Map();
    for (const item of items) {
      if (!item || !item.id || !item.pngBase64) continue;
      const safeId = String(item.id).replace(/[^a-zA-Z0-9_-]/g, '_');
      const b64 = String(item.pngBase64).replace(/^data:image\/\w+;base64,/, '');
      fs.writeFileSync(path.join(tmpDir, `${safeId}.png`), Buffer.from(b64, 'base64'));
      metaById.set(safeId, { origId: item.id, minWordX: Number(item.minWordX || 0) });
    }
    if (metaById.size === 0) return { texts: {}, supported: true, engine: 'winrt' };

    const psPath = path.join(tmpDir, 'run-ocr.ps1');
    const outJsonPath = path.join(tmpDir, 'ocr-result.json');
    fs.writeFileSync(psPath, WIN_OCR_PS_SCRIPT, 'utf8');

    await execFileAsync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath, tmpDir, langTag, outJsonPath],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 15000 }
    );

    const rawJson = fs.existsSync(outJsonPath) ? fs.readFileSync(outJsonPath, 'utf8') : '{}';
    const parsed = JSON.parse((rawJson || '{}').trim() || '{}');
    const texts = {};
    for (const [safeId, info] of metaById.entries()) {
      const cleaned = cleanRecognizedText(parsed[safeId], info.minWordX);
      if (cleaned) texts[info.origId] = cleaned;
    }
    reconcileContextualTokens(texts);
    return { texts, supported: true, engine: 'winrt' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { }
  }
}

/**
 * Cross-platform OCR entry: runs pure-WASM PaddleOCR (macOS/Linux/Windows) first,
 * falling back to Windows.Media.Ocr only if WASM runtime fails.
 */
async function recognizeGlyphCrops(items, options = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { texts: {}, supported: true, engine: 'paddleocr-wasm' };
  }

  try {
    const { ocr, PureImageRaw } = await getPaddleOcr();
    const texts = {};
    for (const item of items) {
      if (!item || !item.id || (!item.pngBase64 && !item.rgbaBase64)) continue;
      let imgRaw;
      if (item.rgbaBase64 && item.width && item.height) {
        const buf = Buffer.from(String(item.rgbaBase64), 'base64');
        imgRaw = new PureImageRaw({ data: new Uint8ClampedArray(buf), width: item.width, height: item.height });
      } else {
        const b64 = String(item.pngBase64).replace(/^data:image\/\w+;base64,/, '');
        const decoded = decodePngRgba(Buffer.from(b64, 'base64'));
        imgRaw = new PureImageRaw(decoded);
      }
      const res = await ocr.detect(imgRaw);
      const rawLines = (res?.texts || [])
        .filter(t => t && t.text && (t.mean ?? 1) >= 0.45)
        .map(t => ({ text: String(t.text), box: t.box }));
      const cleaned = cleanRecognizedText(rawLines, Number(item.minWordX || 0));
      if (cleaned) texts[item.id] = cleaned;
    }
    reconcileContextualTokens(texts);
    return { texts, supported: true, engine: 'paddleocr-wasm' };
  } catch (err) {
    if (process.platform === 'win32') {
      try {
        return await recognizeWithWindowsFallback(items, options.langTag || 'zh-Hans-CN');
      } catch (_) { }
    }
    return { texts: {}, supported: false, engine: 'none', error: err.message };
  }
}

module.exports = {
  recognizeGlyphCrops,
  cleanRecognizedText,
  reconcileContextualTokens,
  decodePngRgba
};
