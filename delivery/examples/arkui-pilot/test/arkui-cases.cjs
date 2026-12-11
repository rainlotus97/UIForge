const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: wait } = require('node:timers/promises');

const [target, output] = process.argv.slice(2);
if (!target || !output) throw new Error('Expected hdc target and output directory');
const bundle = 'com.example.deliverypilot';
const remote = `/data/local/tmp/delivery-pilot-${process.pid}.json`;
const local = path.join(output, 'device-layout.json');

function hdc(...args) {
  const result = spawnSync('hdc', ['-t', target, ...args], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (result.error || result.status !== 0 || /\[Fail\]/i.test(result.stdout)) {
    throw new Error(result.error?.message || result.stderr || result.stdout);
  }
  return result.stdout;
}

function flatten(item, result = []) {
  if (item.attributes) result.push(item.attributes);
  item.children?.forEach(child => flatten(child, result));
  return result;
}

async function nodeBy(id, text) {
  for (let attempt = 0; attempt < 8; attempt++) {
    hdc('shell', 'uitest', 'dumpLayout', '-b', bundle, '-p', remote);
    hdc('file', 'recv', remote, local);
    const node = flatten(JSON.parse(fs.readFileSync(local, 'utf8'))).find(attributes =>
      (attributes.id === id || attributes.key === id) && (!text || attributes.text === text));
    if (node) return node;
    await wait(350);
  }
  throw new Error(`Expected ${id}${text ? ` with text "${text}"` : ''}`);
}

async function press(id) {
  const node = await nodeBy(id);
  const coordinates = node.bounds.match(/-?\d+/g)?.map(Number);
  if (coordinates?.length !== 4) throw new Error(`Missing bounds for ${id}`);
  const [x1, y1, x2, y2] = coordinates;
  hdc('shell', 'uitest', 'uiInput', 'click', String(Math.floor((x1 + x2) / 2)), String(Math.floor((y1 + y2) / 2)));
}

(async () => {
  let outcome;
  try {
    await nodeBy('save-state', 'Ready');
    await press('mode-off');
    await nodeBy('current-mode', 'Mode: off');
    await press('mode-all');
    await nodeBy('current-mode', 'Mode: all');
    hdc('shell', 'aa', 'force-stop', bundle);
    hdc('shell', 'aa', 'start', '-a', 'EntryAbility', '-b', bundle);
    await nodeBy('current-mode', 'Mode: all');
    outcome = { id: 'save-mode', status: 'PASS' };
  } catch (error) {
    outcome = { id: 'save-mode', status: 'FAIL', summary: error.message };
  } finally {
    try { hdc('shell', 'rm', '-f', remote); } catch { /* preserve the case result */ }
  }
  fs.writeFileSync(path.join(output, 'cases.json'), JSON.stringify({ cases: [outcome] }));
  if (outcome.status === 'FAIL') process.exitCode = 1;
})();
