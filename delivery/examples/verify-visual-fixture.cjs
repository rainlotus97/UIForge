const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

const verifier = process.argv[2] && path.resolve(process.argv[2]);
if (!verifier) throw new Error('Usage: node delivery/examples/verify-visual-fixture.cjs <visual-verifier/src/cli.js> [output]');
const output = path.resolve(process.argv[3] || 'reports/visual-delivery-proof');
const { PNG } = createRequire(verifier)('pngjs');
fs.mkdirSync(output, { recursive: true });
const [width, height] = [160, 100];
const box = { x: 20, y: 20, width: 100, height: 60 };
const root = { id: 'root', type: 'Box', layout: { boundingBox: { x: 0, y: 0, width, height } },
  children: [{ id: 'panel', type: 'Box', layout: { boundingBox: box }, meta: { visualPriority: 'critical' } }] };
const ir = path.join(output, 'design-ir2.json');
const truth = path.join(output, 'truth.png');
fs.writeFileSync(ir, JSON.stringify({ meta: { viewport: { width, height, devicePixelRatio: 1 } }, root }));
const reference = new PNG({ width, height });
for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const onPanel = x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;
    reference.data.set(onPanel ? [0, 102, 92, 255] : [255, 255, 255, 255], (y * width + x) * 4);
  }
}
fs.writeFileSync(truth, PNG.sync.write(reference));
for (const [name, left, color, expected] of [['matching', 20, '#00665c', 'PASS'], ['layout-regression', 47, '#a42536', 'FAIL']]) {
  const html = path.join(output, `${name}.html`);
  const report = path.join(output, name);
  fs.writeFileSync(html, `<!doctype html><style>body{margin:0;background:#fff}main{width:160px;height:100px}div{position:absolute;top:20px;left:${left}px;width:100px;height:60px;background:${color}}</style><main data-ir-id="root"><div data-ir-id="panel"></div></main>`);
  const processResult = spawnSync(process.execPath, [verifier, '--ir', ir, '--html', html, '--truth', truth, '--out', report, '--midscene', 'off'],
    { stdio: 'inherit', windowsHide: true, timeout: 40000 });
  const result = JSON.parse(fs.readFileSync(path.join(report, 'report.json'), 'utf8'));
  assert.equal(result.status, expected);
  assert.equal(processResult.status, expected === 'PASS' ? 0 : 1);
}
