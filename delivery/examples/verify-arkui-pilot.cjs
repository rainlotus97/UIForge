const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { git } = require('../git.cjs');
const { Client } = require('../mcp.cjs');
const { VERSION, revisionFor } = require('../protocol.cjs');

const target = process.env.DELIVERY_HDC_TARGET;
if (!target) throw new Error('Set DELIVERY_HDC_TARGET to the pilot device');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-arkui-'));
const repo = path.join(root, 'repo');
const output = path.resolve(process.argv[2] || 'reports/arkui-delivery-proof');
const cases = [{ id: 'save-mode', check: 'functional', owner: 'settings', expected: 'Persist the alert mode after reopening the ability' }];
const proof = {};
const project = {
  project: 'arkui-pilot', platform: 'arkui', repo, artifacts: path.join(output, 'blobs'),
  arkui: { device: target, bundle: 'com.example.deliverypilot', ability: 'EntryAbility',
    build: ['node', 'test/build-hap.cjs'], hap: 'entry/build/default/outputs/default/entry-default-signed.hap' },
  checks: { build: { mode: 'arkui', installOnly: true }, functional: { mode: 'arkui',
    command: ['node', 'test/arkui-cases.cjs', '{device}', '{output}'], report: 'cases.json' } }
};

async function withService(name, config, run) {
  const filename = path.join(root, `${name}.json`);
  fs.writeFileSync(filename, JSON.stringify({ ...config, state: path.join(root, name) }));
  const proc = spawn(process.execPath, [path.resolve(__dirname, '../server.cjs'), 'test', '--config', filename, '--port', '0'],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let log = '';
      proc.stderr.on('data', data => {
        log += data;
        const match = log.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
        if (match) resolve(match[0]);
      });
      proc.once('error', reject);
      proc.once('exit', code => reject(new Error(`Test MCP stopped (${code}): ${log}`)));
    });
    return await run(new Client(endpoint));
  } finally {
    if (proc.exitCode === null) {
      const stopped = new Promise(resolve => proc.once('close', resolve));
      proc.kill();
      await stopped;
    }
  }
}

async function check(client, label, candidateSha, expected) {
  const request = { version: VERSION, project: project.project, platform: project.platform, candidateSha,
    revision: revisionFor(cases), cases, checks: ['build', 'functional'], jobKey: label };
  await client.call('start', { request });
  for (let retry = 0; retry < 480; retry++) {
    const job = await client.call('status', { jobId: label });
    if (job.state === 'FINISHED') {
      proof[label] = job.result;
      fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(proof, null, 2));
      console.log(`${label}: ${job.result.status}`);
      assert.equal(job.result.status, expected, JSON.stringify(job.result));
      return;
    }
    await delay(250);
  }
  throw new Error(`${label} did not finish`);
}

(async () => {
  fs.mkdirSync(output, { recursive: true });
  fs.cpSync(path.join(__dirname, 'arkui-pilot'), repo, { recursive: true });
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'ArkUI settings pilot']);
  const good = await git(repo, ['rev-parse', 'HEAD']);
  const source = path.join(repo, 'entry/src/main/ets/pages/Settings.ets');
  fs.writeFileSync(source, fs.readFileSync(source, 'utf8').replace("this.store.put('mode', mode)", "this.store.put('mode', 'off')"));
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'Intentionally break mode persistence']);
  const bad = await git(repo, ['rev-parse', 'HEAD']);
  await withService('board', project, async client => {
    await check(client, 'passing-candidate', good, 'PASS');
    try { await check(client, 'bad-save', bad, 'FAIL'); }
    finally { await check(client, 'restored-candidate', good, 'PASS'); }
  });
  await withService('no-device', { ...project, arkui: { ...project.arkui, device: 'delivery-missing-device' } },
    client => check(client, 'missing-device', good, 'UNAVAILABLE'));
})().catch(error => { console.error(error); process.exitCode = 1; });
