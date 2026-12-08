const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '../..');

const CORE_SCRIPTS = [
  'packages/ir2-core/utils.js',
  'packages/ir2-core/style-parser.js',
  'packages/ir2-core/l1-extractor.js',
  'packages/ir2-core/layout-infer.js',
  'packages/ir2-core/vlm-bridge.js',
  'packages/ir2-core/validator.js',
  'packages/emitters/html-emitter.js',
  'packages/verifier/diff-engine.js'
];

const { emitHtmlDocument } = require('../emitters/html-emitter');
const { applyStressTestTexts, applyVlmPatch } = require('../ir2-core/vlm-bridge');
const { recognizeGlyphCrops } = require('../ir2-core/local-ocr');
const { validateIR2 } = require('../ir2-core/validator');
const {
  verifyFidelity,
  verifyAdaptiveInvariants,
  verifyStressMatrix,
  verifyStateTransitions
} = require('./diff-engine');

async function launchBrowser(chromium) {
  const attempts = [
    { channel: 'msedge', headless: true },
    { channel: 'chrome', headless: true },
    { headless: true }
  ];
  let lastErr = null;
  for (const opts of attempts) {
    try {
      return await chromium.launch(opts);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to launch Chromium/Chrome/Edge via playwright-core: ${lastErr?.message}`);
}

async function injectIR2Runtime(page) {
  for (const rel of CORE_SCRIPTS) {
    const abs = path.join(ROOT_DIR, rel);
    await page.addScriptTag({ content: fs.readFileSync(abs, 'utf8') });
  }
}

async function parseSvgAndCaptureGroundTruth(browser, svgXml, sourcePlatform = 'svg') {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
  try {
    await page.setContent(`<!DOCTYPE html><html><body style="margin:0;padding:0;background:#0B1120;"><div id="mount" style="display:inline-block;">${svgXml}</div></body></html>`);
    await injectIR2Runtime(page);

    let irDoc = await page.evaluate((platform) => {
      const svgEl = document.querySelector('#mount svg');
      const l1 = window.IR2.L1Extractor.extractL1Scene(svgEl);
      return window.IR2.LayoutInfer.buildIR2Document(l1, { sourcePlatform: platform });
    }, sourcePlatform);

    const crops = await page.evaluate(async (doc) => {
      return await window.IR2.VlmBridge.renderOcrGlyphCrops(doc);
    }, irDoc);
    if (crops.length > 0) {
      const ocrRes = await recognizeGlyphCrops(crops);
      if (ocrRes.texts && Object.keys(ocrRes.texts).length > 0) {
        const calibrated = await page.evaluate(async ({ doc, texts }) => {
          return await window.IR2.VlmBridge.calibrateOutlinedTextTypography(doc, texts);
        }, { doc: irDoc, texts: ocrRes.texts });
        irDoc = applyVlmPatch(irDoc, calibrated).doc;
      }
    }

    const svgLoc = page.locator('#mount svg');
    const groundTruthPng = await svgLoc.screenshot({ type: 'png' });
    return { irDoc, groundTruthPng };
  } finally {
    await page.close();
  }
}

async function collectHtmlSnapshot(browser, irDoc, { viewportWidth = null, background = '#0B1120' } = {}) {
  const vp = irDoc.meta.viewport;
  const w = Math.round(viewportWidth || vp.width);
  const h = Math.max(Math.round(vp.height), 400);
  const page = await browser.newPage({ viewport: { width: Math.max(w + 40, 320), height: h + 160 }, deviceScaleFactor: 1 });
  try {
    const html = emitHtmlDocument(irDoc, { viewportWidth: w, background });
    await page.setContent(html, { waitUntil: 'load' });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT_DIR, 'packages/ir2-core/utils.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT_DIR, 'packages/verifier/diff-engine.js'), 'utf8') });

    const snap = await page.evaluate((doc) => {
      return window.IR2.DiffEngine.measureDomSnapshot(doc, document.body, { platform: 'web' });
    }, irDoc);

    const rootLoc = page.locator(`[data-ir-id="${irDoc.root.id}"]`);
    const screenshot = await rootLoc.screenshot({ type: 'png' });
    return { snap, screenshot };
  } finally {
    await page.close();
  }
}

async function collectStateSnapshots(browser, irDoc, background = '#0B1120') {
  const states = irDoc.states || [];
  if (states.length === 0) return { baseline: null, states: {} };

  const vp = irDoc.meta.viewport;
  const page = await browser.newPage({ viewport: { width: Math.round(vp.width) + 40, height: Math.round(vp.height) + 160 }, deviceScaleFactor: 1 });
  try {
    const html = emitHtmlDocument(irDoc, { background });
    await page.setContent(html, { waitUntil: 'load' });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT_DIR, 'packages/ir2-core/utils.js'), 'utf8') });
    await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT_DIR, 'packages/verifier/diff-engine.js'), 'utf8') });

    const baseline = await page.evaluate((doc) => {
      return window.IR2.DiffEngine.measureDomSnapshot(doc, document.body, { platform: 'web', stateName: 'default' });
    }, irDoc);

    const stateSnaps = {};
    for (const st of states) {
      // Reset to clean HTML before each state trigger
      await page.setContent(html, { waitUntil: 'load' });
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT_DIR, 'packages/ir2-core/utils.js'), 'utf8') });
      await page.addScriptTag({ content: fs.readFileSync(path.join(ROOT_DIR, 'packages/verifier/diff-engine.js'), 'utf8') });

      await page.locator(`[data-ir-id="${st.triggerNodeId}"]`).click();
      await page.waitForTimeout(300);

      stateSnaps[st.id] = await page.evaluate(({ doc, stateName }) => {
        return window.IR2.DiffEngine.measureDomSnapshot(doc, document.body, { platform: 'web', stateName });
      }, { doc: irDoc, stateName: st.id });
    }

    return { baseline, states: stateSnaps };
  } finally {
    await page.close();
  }
}

/** Run full 4-mode closed-loop Web verification for a single SVG fixture */
async function verifySvgFixtureWithPlaywright(browser, fixtureName, svgXml) {
  const { irDoc, groundTruthPng } = await parseSvgAndCaptureGroundTruth(browser, svgXml, 'svg');
  const validation = validateIR2(irDoc);

  // Mode 1: 1:1 Fidelity
  const { snap: fidelitySnap, screenshot: actualPng } = await collectHtmlSnapshot(browser, irDoc);
  const fidelity = verifyFidelity(irDoc, fidelitySnap, {
    groundTruthPng,
    actualPng,
    dpr: 1,
    positionTol: 5,
    sizeTol: 6,
    textWidthTol: 22
  });

  // Mode 2: Multi-Viewport Adaptive Invariants (0.85x, 1.0x, 1.25x)
  const vpW = irDoc.meta.viewport.width;
  const scaleSnapshots = {};
  for (const scale of [0.85, 1.0, 1.25]) {
    const { snap } = await collectHtmlSnapshot(browser, irDoc, { viewportWidth: Math.round(vpW * scale) });
    snap.scaleFactor = scale;
    scaleSnapshots[String(scale)] = snap;
  }
  const adaptive = verifyAdaptiveInvariants(irDoc, scaleSnapshots);

  // Mode 3: Stress Matrix (normal, empty, long, unbroken)
  const stressSnapshots = { normal: fidelitySnap };
  for (const mode of ['empty', 'long', 'unbroken']) {
    const mutatedDoc = applyStressTestTexts(irDoc, mode);
    const { snap } = await collectHtmlSnapshot(browser, mutatedDoc);
    stressSnapshots[mode] = snap;
  }
  const stress = verifyStressMatrix(irDoc, stressSnapshots);

  // Mode 4: State Transitions
  let statesReport = { mode: 'state_transitions', passed: true, states: [] };
  if ((irDoc.states || []).length > 0) {
    const { baseline, states } = await collectStateSnapshots(browser, irDoc);
    statesReport = verifyStateTransitions(irDoc, baseline, states);
  }

  const allPassed = validation.valid && fidelity.passed && adaptive.passed && stress.passed && statesReport.passed;

  return {
    fixture: fixtureName,
    allPassed,
    validation,
    fidelity,
    adaptive,
    stress,
    states: statesReport
  };
}

module.exports = {
  launchBrowser,
  verifySvgFixtureWithPlaywright,
  parseSvgAndCaptureGroundTruth,
  collectHtmlSnapshot
};
