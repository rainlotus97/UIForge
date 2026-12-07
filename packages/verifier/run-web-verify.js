const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const { launchBrowser, verifySvgFixtureWithPlaywright } = require('./playwright-collector');

const ROOT_DIR = path.resolve(__dirname, '../..');
const FIXTURES_DIR = path.join(ROOT_DIR, 'fixtures');
const REPORTS_DIR = path.join(ROOT_DIR, 'reports');

async function main() {
  const files = fs.readdirSync(FIXTURES_DIR).filter(f => f.endsWith('.svg')).sort();
  if (files.length === 0) {
    console.error('No SVG fixtures found in fixtures/');
    process.exit(1);
  }

  const browser = await launchBrowser(chromium);
  const results = [];
  let hasFailure = false;

  try {
    console.log(`\nRunning IR2 Closed-Loop Web Verification across ${files.length} fixtures...\n`);
    for (const file of files) {
      const svgXml = fs.readFileSync(path.join(FIXTURES_DIR, file), 'utf8');
      const res = await verifySvgFixtureWithPlaywright(browser, file, svgXml);
      results.push(res);
      if (!res.allPassed) hasFailure = true;

      const pix = res.fidelity.pixelDiff?.global?.matchRatio ?? 0;
      console.log(
        `[${res.allPassed ? 'PASS' : 'FAIL'}] ${file} | ` +
        `Schema:${res.validation.score} | ` +
        `Geo:${res.fidelity.geometryScore}% (${res.fidelity.passedGeometry}/${res.fidelity.totalChecked}) | ` +
        `Pixel:${Math.round(pix * 100)}% | ` +
        `Adaptive:${res.adaptive.passed ? 'OK' : 'FAIL'} | ` +
        `Stress:${res.stress.passed ? 'OK' : 'FAIL'} | ` +
        `States:${res.states.passed ? `OK(${res.states.states.length})` : 'FAIL'}`
      );

      if (!res.allPassed) {
        if (!res.validation.valid) console.log('  Validation errors:', res.validation.errors);
        if (res.fidelity.geometryDrifts.length) console.log('  Geometry drifts:', JSON.stringify(res.fidelity.geometryDrifts, null, 2));
        if (res.fidelity.textMismatches.length) console.log('  Text mismatches:', res.fidelity.textMismatches);
        if (!res.adaptive.passed) console.log('  Adaptive failures:', JSON.stringify(res.adaptive.scales.filter(s => !s.passed), null, 2));
        if (!res.stress.passed) console.log('  Stress failures:', JSON.stringify(res.stress.cases.filter(c => !c.passed), null, 2));
        if (!res.states.passed) console.log('  State failures:', JSON.stringify(res.states.states.filter(s => !s.passed), null, 2));
      }
    }
  } finally {
    await browser.close();
  }

  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const reportPath = path.join(REPORTS_DIR, 'web-verify-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
  console.log(`\nReport written to ${reportPath}`);

  if (hasFailure) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
