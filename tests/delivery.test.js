const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { VERSION, artifacts, evidence, verifyGate, missingFunctionalCases } = require('../delivery/protocol.cjs');
const { database: openDatabase, runProcess, stageJobs } = require('../delivery/jobs.cjs');
const { git } = require('../delivery/git.cjs');
const { Client, serve, tool, record } = require('../delivery/mcp.cjs');
const { requirementTools, validateBaseline } = require('../delivery/requirements.cjs');
const { stageTools } = require('../delivery/server.cjs');
const { createRunner } = require('../delivery/runner.cjs');
const { grantFor } = require('../delivery/publish.cjs');

const databases = new Map();
function database(directory, name) {
  const db = openDatabase(directory, name);
  for (const [root, resources] of databases) {
    if (directory === root || directory.startsWith(root + path.sep)) resources.push(db);
  }
  return db;
}

function tempfile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-test-'));
  const resources = [];
  databases.set(root, resources);
  t.after(() => {
    resources.forEach(db => db.close());
    databases.delete(root);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return root;
}

async function server(t, name, tools) {
  const instance = serve(name, tools, { port: 0 });
  await once(instance, 'listening');
  t.after(() => new Promise(resolve => { instance.close(resolve); instance.closeAllConnections(); }));
  return `http://127.0.0.1:${instance.address().port}/mcp`;
}

async function freePort() {
  const instance = http.createServer();
  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  const port = instance.address().port;
  await new Promise(resolve => instance.close(resolve));
  return port;
}

async function setupRepo(root) {
  const repo = path.join(root, 'project');
  fs.mkdirSync(repo);
  await git(repo, ['init', '-b', 'main']);
  fs.copyFileSync(path.join(__dirname, '../delivery/examples/web-pilot.cjs'), path.join(repo, 'server.cjs'));
  const source = fs.readFileSync(path.join(repo, 'server.cjs'), 'utf8');
  fs.writeFileSync(path.join(repo, 'server.cjs'), source.replace("process.env.PILOT_BROKEN === 'yes'", 'true'));
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'Seed intentionally broken candidate']);
  return { repo, baseSha: await git(repo, ['rev-parse', 'HEAD']) };
}

function sample(baseSha) {
  return { version: VERSION, project: 'pilot', platform: 'web', baseSha, title: 'Repair alert mode',
    behaviors: [{ id: 'save', requirement: 'Save alert mode', flow: 'Save then reload',
      api: { decision: 'reuse', operations: ['getAlertSettings', 'updateAlertSettings'], enums: ['AlertMode'] },
      ui: { kind: 'modify_page', route: '/' }, cases: ['save-mode'] }],
    openapi: { openapi: '3.1.0', paths: { '/api/settings': { get: { operationId: 'getAlertSettings' },
      patch: { operationId: 'updateAlertSettings' } } }, components: { schemas: { AlertMode: { enum: ['off', 'local', 'all'] } } } },
    cases: [{ id: 'save-mode', check: 'functional', owner: 'settings', expected: 'Mode is persisted', steps: [
      { action: 'select', testId: 'mode', value: 'all' }, { action: 'click', testId: 'save' },
      { action: 'text', testId: 'state', value: 'Saved' },
      { action: 'response', path: '/api/settings', status: 200, field: 'mode', value: 'all' }
    ] }],
    tasks: [{ id: 'settings', title: 'Repair settings', behaviors: ['save'], paths: ['server.cjs'], dependsOn: [] }]
  };
}

function stage(t, config, name, root) {
  const directory = path.join(root, name);
  const db = database(directory, 'stage');
  const blobRoot = path.join(root, 'blobs');
  return server(t, name, stageTools(name, config, db, { ...artifacts(blobRoot), root: blobRoot }, directory));
}

async function eventually(callback, message, wait = 35000) {
  const end = Date.now() + wait;
  while (Date.now() < end) {
    const result = await callback();
    if (result) return result;
    await delay(80);
  }
  assert.fail(message);
}

test('release gate rejects missing and stale candidate, revision or platform evidence', () => {
  const request = { candidateSha: 'a'.repeat(40), revision: 'b'.repeat(64), platform: 'web' };
  const row = evidence(request, 'functional', 'PASS');
  assert.deepEqual(verifyGate(request, [row], ['functional']), []);
  for (const change of [{ status: 'NOT_RUN' }, { revision: 'c'.repeat(64) }, { platform: 'arkui' }, { candidateSha: 'd'.repeat(40) }]) {
    assert.deepEqual(verifyGate(request, [{ ...row, ...change }], ['functional']), ['functional']);
  }
  assert.deepEqual(missingFunctionalCases([{ check: 'functional', id: 'save' }], [row]), ['save']);
  assert.deepEqual(missingFunctionalCases([{ check: 'functional', id: 'save' }], [{ ...row, cases: [{ id: 'save', status: 'PASS' }] }]), []);
});

test('requirements revisions are independently addressable and only approved hashes freeze', async t => {
  const root = tempfile(t);
  const data = sample('a'.repeat(40));
  const { order, revision } = validateBaseline(data);
  const endpoint = await server(t, 'requirements', requirementTools(database(root, 'drafts'), artifacts(path.join(root, 'assets'))));
  const service = new Client(endpoint);
  const { draftId } = await service.call('create_draft', { draft: data });
  assert.deepEqual(order, ['settings']);
  await assert.rejects(service.call('freeze_draft', { draftId, version: 1, approval: '0'.repeat(64) }), /Approval/);
  const baseline = await service.call('freeze_draft', { draftId, version: 1, approval: revision });
  assert.equal(baseline.ref.sha256, revision);
  await service.call('update_draft', { draftId, version: 1, draft: { ...data, title: 'Updated' } });
  assert.equal((await service.call('get_draft', { draftId, version: 1 })).draft.title, data.title);
  await assert.rejects(service.call('freeze_draft', { draftId, version: 1, approval: revision }), /changed/);
});

test('stopping an active stage waits for its process then preserves a canceled record', { timeout: 15000 }, async t => {
  const dir = tempfile(t);
  let started = false;
  const jobs = stageJobs(database(dir, 'jobs'), async (_request, { signal }) => {
    await runProcess(process.execPath, ['-e', 'setInterval(() => {}, 2000)'], {
      cwd: dir, signal, onSpawn: () => { started = true; }
    });
    return { status: 'PASS' };
  });
  jobs.start({ jobKey: 'stoppable' });
  await eventually(() => started, 'Worker process did not start', 5000);
  assert.equal(jobs.cancel('stoppable').state, 'STOPPING');
  const final = await eventually(() => {
    const job = jobs.status('stoppable');
    return job.state === 'CANCELED' && job;
  }, 'Worker process did not terminate', 5000);
  assert.equal(final.result.status, 'CANCELED');
  assert.equal(jobs.start({ jobKey: 'stoppable' }).state, 'CANCELED');
});

test('Web test MCP independently fails a real save assertion and returns candidate-bound evidence', { timeout: 40000 }, async t => {
  const root = tempfile(t);
  const { repo, baseSha } = await setupRepo(root);
  const port = await freePort();
  const config = { project: 'pilot', platform: 'web', repo,
    checks: { functional: { mode: 'web', origin: `http://127.0.0.1:${port}`, start: ['node', 'server.cjs', '{port}'] } } };
  const client = new Client(await stage(t, config, 'test', root));
  const baseline = sample(baseSha);
  const request = { version: VERSION, project: 'pilot', platform: 'web', revision: validateBaseline(baseline).revision,
    candidateSha: baseSha, cases: baseline.cases, checks: ['functional'], jobKey: 'web-failure' };
  const job = await client.call('start', { request });
  const outcome = await eventually(async () => {
    const current = await client.call('status', { jobId: job.jobId });
    return current.state === 'FINISHED' && current.result;
  }, 'Browser check did not finish');
  assert.equal(outcome.status, 'FAIL', JSON.stringify(outcome));
  assert.equal(outcome.checks[0].cases[0].id, 'save-mode');
  assert.equal(outcome.checks[0].cases[0].status, 'FAIL');
  assert.equal(outcome.checks[0].candidateSha, baseSha);
  assert.equal(outcome.checks[0].cases[0].screenshot.type, 'image/png');
});

test('independent MCPs deliver through quota takeover, real test failure, rework and one Draft PR', { timeout: 90000 }, async t => {
  const root = tempfile(t);
  const { repo, baseSha } = await setupRepo(root);
  const remote = path.join(root, 'remote.git');
  await git(root, ['init', '--bare', remote]);
  await git(repo, ['remote', 'add', 'origin', remote]);
  await git(repo, ['push', 'origin', 'HEAD:main']);
  const githubPort = await freePort();
  let pr;
  let posts = 0;
  const github = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify(pr ? [pr] : []));
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks));
      posts++;
      const sha = await git(remote, ['rev-parse', `refs/heads/${data.head}`]);
      pr = { ...data, number: 1, html_url: `http://127.0.0.1:${githubPort}/example/pilot/pull/1`, head: { sha } };
      return res.end(JSON.stringify(pr));
    }
    res.writeHead(405);
    res.end('{}');
  });
  github.listen(githubPort, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections(); }));
  const agent = path.join(root, 'controlled-agent.cjs');
  fs.writeFileSync(agent, `const fs = require('fs'); const mode = process.argv[2];
    let input = ''; process.stdin.on('data', d => {input += d;});
    process.stdin.on('end', () => {
      if (mode === 'quota') { console.error('usage limit reached'); process.exitCode = 1; return; }
      if (mode === 'review') return console.log(JSON.stringify({status:'PASS',findings:[]}));
      if (mode === 'qa') return console.log(JSON.stringify({status:'PASS',summary:'Evidence exercised'}));
      const file = fs.readFileSync('server.cjs', 'utf8');
      fs.writeFileSync('server.cjs', input.includes('"status": "FAIL"') ? file.replace('const broken = true;', 'const broken = false;') : file + '\\n// development attempt\\n');
      console.log(JSON.stringify({session_id:'mock-session',result:'Changed settings'}));
    });`);
  const port = await freePort();
  const requiredChecks = ['build', 'functional', 'qa', 'review'];
  const config = { project: 'pilot', platform: 'web', profile: 'delivery', target: 'main', repo, requiredChecks,
    reviewAgent: 'reviewer', qaAgent: 'qa', defaultAgent: 'limited',
    agents: Object.fromEntries([['limited', 'quota'], ['replacement', 'build'], ['reviewer', 'review'], ['qa', 'qa']].map(([name, mode]) =>
      [name, { command: process.execPath, args: [agent, mode], readOnly: ['review', 'qa'].includes(mode) }])),
    checks: { build: { command: ['node', '--check', 'server.cjs'] },
      functional: { mode: 'web', origin: `http://127.0.0.1:${port}`, start: ['node', 'server.cjs', '{port}'] } },
    github: { target: 'main', repository: 'example/pilot', api: `http://127.0.0.1:${githubPort}`, testRemote: remote.replaceAll('\\', '/'),
      grantEnv: 'DELIVERY_IT_SECRET', tokenEnv: 'DELIVERY_IT_TOKEN' }, publishGrantEnv: 'DELIVERY_IT_SECRET'
  };
  process.env.DELIVERY_IT_SECRET = 'integration-only-key';
  process.env.DELIVERY_IT_TOKEN = 'loopback-test-token';
  t.after(() => { delete process.env.DELIVERY_IT_SECRET; delete process.env.DELIVERY_IT_TOKEN; });
  // Git records the spelling passed to remote add on this OS.
  config.github.testRemote = await git(repo, ['remote', 'get-url', '--push', 'origin']);
  config.stages = Object.fromEntries(await Promise.all(['implement', 'test', 'review', 'publish'].map(async name => [name, await stage(t, config, name, root)])));
  config.stages.requirements = await server(t, 'requirements', requirementTools(database(path.join(root, 'requirements'), 'drafts'), artifacts(path.join(root, 'blobs'))));
  process.env.UI_FORGE_STORE_DIR = path.join(root, 'ui-forge');
  t.after(() => { delete process.env.UI_FORGE_STORE_DIR; });
  const uiStore = require('../packages/mcp-server/store');
  const { exportComponent, readComponentArtifact } = require('../packages/mcp-server/component-snapshot');
  const viewport = { width: 160, height: 100 };
  const saved = uiStore.saveBundle({ title: 'Pilot components', items: [{ id: 'settings-ui',
    rawSvg: '<svg viewBox="0 0 160 100"/>', viewport,
    irJson: { schemaVersion: '2.2.0', meta: { viewport }, tokens: {},
      root: { id: 'settings', type: 'Box', meta: { renderMode: 'native' }, layout: { boundingBox: { x: 0, y: 0, ...viewport } },
        children: [{ id: 'save-control', type: 'Button', meta: { renderMode: 'native' },
          layout: { boundingBox: { x: 10, y: 10, width: 80, height: 24 } } }] } },
    blueprintJson: { tree: { id: 'settings' } } }] });
  config.stages.ui = await server(t, 'ui', {
    export_component_snapshot: tool('Export saved component', record, exportComponent),
    read_component_artifact: tool('Read exported artifact', record, readComponentArtifact)
  });
  const runDb = database(path.join(root, 'runner'), 'state');
  let runner = createRunner(runDb, config, artifacts(path.join(root, 'blobs')));
  const imported = await runner.tools.import_component.call({ bundleId: saved.id, itemId: 'settings-ui' });
  const draft = sample(baseSha);
  draft.components = [{ id: 'settings-card', ref: imported.ref }];
  draft.behaviors[0].ui.bindings = [{ instance: 'settings-card', node: 'settings', event: 'change' }];
  const created = await runner.tools.create_draft.call({ draft });
  const args = { draftId: created.draftId, version: 1, approval: validateBaseline(draft).revision };
  const { id: runId } = await runner.tools.approve_and_start.call(args);
  assert.equal((await runner.tools.approve_and_start.call(args)).id, runId);
  await runner.tools.pause_run.call({ runId });
  await runner.tick();
  assert.deepEqual(runner.tools.run_status.call({ runId }).jobs, {});
  await runner.tools.resume_run.call({ runId });
  await eventually(async () => {
    await runner.tick();
    return runner.tools.run_status.call({ runId }).units.settings.failure?.code === 'QUOTA';
  }, 'Quota was not surfaced as an explicit hold');
  runner = createRunner(runDb, config, artifacts(path.join(root, 'blobs')));
  await runner.tools.reassign.call({ runId, unitId: 'settings', agent: 'replacement' });
  const finished = await eventually(async () => {
    await runner.tick();
    const state = runner.tools.run_status.call({ runId });
    if (state.paused) assert.fail(JSON.stringify(state.hold || state.events.at(-1)));
    return state.phase === 'complete' && state;
  }, 'No reviewed and published candidate', 60000);
  assert.equal(finished.units.settings.attempts.length, 3);
  assert.equal(finished.units.settings.repairs, 1);
  assert.equal(finished.componentChecks[0].checks.find(check => check.check === 'component-runtime').status, 'NOT_RUN');
  const schemaEvidence = finished.componentChecks[0].checks.find(check => check.check === 'component-schema');
  assert.equal(schemaEvidence.status, 'PASS');
  const reportChunk = await runner.tools.read_run_artifact.call({ runId, ref: schemaEvidence.report });
  assert.equal(JSON.parse(Buffer.from(reportChunk.base64, 'base64')).valid, true);
  assert.deepEqual(verifyGate(finished, finished.evidence, requiredChecks), []);
  assert.equal(pr.draft, true);
  assert.equal(pr.base, 'main');
  assert.equal(pr.head.sha, finished.candidateSha);
  const publisher = new Client(config.stages.publish);
  const request = { version: VERSION, project: 'pilot', platform: 'web', revision: finished.revision,
    target: 'main', candidateSha: finished.candidateSha, evidence: finished.evidence, runId, jobKey: 'repeat-publish' };
  request.grant = grantFor(process.env.DELIVERY_IT_SECRET, request);
  await publisher.call('start', { request });
  const repeated = await eventually(async () => {
    const state = await publisher.call('status', { jobId: request.jobKey });
    return state.state === 'FINISHED' && state.result;
  }, 'Repeated publish did not complete');
  assert.equal(repeated.status, 'PASS', JSON.stringify(repeated));
  assert.equal(posts, 1);
  const alternative = await stage(t, config, 'test', path.join(root, 'alternative'));
  const candidateProfile = {
    ...config, profile: 'candidate', requiredChecks: ['functional'],
    stages: { ...config.stages, test: alternative }
  };
  const alternativeRunner = createRunner(runDb, candidateProfile, artifacts(path.join(root, 'blobs')));
  const candidate = await alternativeRunner.tools.approve_and_start.call({ ...args, candidateSha: finished.candidateSha });
  const checked = await eventually(async () => {
    await alternativeRunner.tick();
    const state = alternativeRunner.tools.run_status.call({ runId: candidate.id });
    if (state.paused) assert.fail(JSON.stringify(state.hold));
    return state.phase === 'complete' && state;
  }, 'Alternative test MCP did not verify the same candidate', 18000);
  assert.equal(checked.candidateSha, finished.candidateSha);
  assert.equal(checked.revision, finished.revision);
  assert.equal(checked.evidence.find(check => check.check === 'functional').status, 'PASS');
  assert.equal(posts, 1);
});
