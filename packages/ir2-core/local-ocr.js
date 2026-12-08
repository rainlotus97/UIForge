const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const OCR_PS_SCRIPT = `
param([string]$Dir, [string]$LangTag, [string]$OutJsonPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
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
if (-not $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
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
 * Clean Windows OCR quirks (inter-CJK spaces, middle-dot decimal points, fullwidth percent).
 */
function cleanRecognizedText(rawLines, minWordX = 0) {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return '';
  const lineTexts = [];

  for (const line of rawLines) {
    const words = Array.isArray(line?.words)
      ? line.words
      : (line?.words ? [line.words] : []);
    const kept = words
      .filter(w => w && w.text && (w.x + w.w * 0.5) >= minWordX)
      .map(w => String(w.text));
    if (kept.length > 0) {
      lineTexts.push(kept.join(' '));
    } else if (minWordX <= 0 && line?.text) {
      lineTexts.push(String(line.text));
    }
  }

  let s = lineTexts.join('\n').trim();
  if (!s) return '';

  // Remove spurious spaces inserted by CJK OCR between Chinese characters
  const cjk = '\\u4e00-\\u9fff';
  s = s.replace(new RegExp(`([${cjk}])\\s+(?=[${cjk}A-Za-z0-9.%°+-])`, 'g'), '$1');
  s = s.replace(new RegExp(`([A-Za-z0-9.%°+-])\\s+(?=[${cjk}])`, 'g'), '$1');

  // Fix Windows OCR turning decimal points into middle dots between digits: "84 · 5" -> "84.5"
  s = s.replace(/(\d)\s*[·•‧．。]\s*(\d)/g, '$1.$2');
  // Normalize fullwidth percent / punctuation back to standard UI characters
  s = s.replace(/％/g, '%').replace(/：/g, '：').replace(/\s+%/g, ' %');
  s = s.replace(/[ \t]{2,}/g, ' ').trim();
  return s;
}

/**
 * Resolve P1/I vs P2-style OCR confusions using same-row / sibling sequence context
 * (e.g. if sibling reads "P2" or "12", "PI" is almost certainly "P1").
 */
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
    // Recover dropped tiny decimal dot in metric values like "81 3 %" -> "81.3 %"
    if (hasDecimalMetric) {
      const decDrop = val.match(/^(\d{1,4})\s+(\d{1,2})(\s*(?:%|km|nm|kw|mw|v|a|kn|°))$/i);
      if (decDrop) {
        textMap[id] = `${decDrop[1]}.${decDrop[2]}${decDrop[3]}`;
      }
    }
  }
  return textMap;
}

/**
 * Recognize base64 PNG glyph crops locally on Windows using Windows.Media.Ocr.
 * items: [{ id: string, pngBase64: string, minWordX?: number }]
 */
async function recognizeGlyphCrops(items, options = {}) {
  if (process.platform !== 'win32' || !Array.isArray(items) || items.length === 0) {
    return { texts: {}, supported: process.platform === 'win32' };
  }

  const langTag = options.langTag || 'zh-Hans-CN';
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

    if (metaById.size === 0) return { texts: {}, supported: true };

    const psPath = path.join(tmpDir, 'run-ocr.ps1');
    const outJsonPath = path.join(tmpDir, 'ocr-result.json');
    fs.writeFileSync(psPath, OCR_PS_SCRIPT, 'utf8');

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
      if (cleaned) {
        texts[info.origId] = cleaned;
      }
    }
    reconcileContextualTokens(texts);
    return { texts, supported: true };
  } catch (err) {
    return { texts: {}, supported: false, error: err.message };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) { }
  }
}

module.exports = {
  recognizeGlyphCrops,
  cleanRecognizedText,
  reconcileContextualTokens
};
