const { randomUUID } = require('node:crypto');
const { VERSION, artifactRef, id, requireThat, verifyGate, missingFunctionalCases, json, hash } = require('./protocol.cjs');
const { Client, tool, object, string, record, integer } = require('./mcp.cjs');
const { grantFor } = require('./publish.cjs');
const { validateBaseline } = require('./requirements.cjs');

function createRunner(db, config, artifacts) {
  db.exec(`CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT NOT NULL,
      at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);`);
  const clients = new Map();
  function endpoint(alias) {
    const target = config.stages?.[alias];
    const url = (Object.hasOwn(config.services || {}, target) && config.services[target]) || target;
    requireThat(typeof url === 'string', `Stage ${alias} has no endpoint`);
    return url;
  }
  function connect(url) {
    if (!clients.has(url)) clients.set(url, new Client(url));
    return clients.get(url);
  }
  const service = alias => connect(endpoint(alias));
  function load(runId) {
    const row = db.prepare('SELECT data FROM runs WHERE id=?').get(id(runId, 'run ID'));
    requireThat(row, 'Unknown run');
    return JSON.parse(row.data);
  }
  function save(run, kind, data = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(run.id, json(run));
      if (kind) db.prepare('INSERT INTO events(run,at,kind,data) VALUES(?,?,?,?)')
        .run(run.id, new Date().toISOString(), kind, json(data));
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function display(run) {
    const { baseline, ...state } = run;
    state.jobs = Object.fromEntries(Object.entries(state.jobs).map(([key, job]) => [key, {
      jobId: job.request.jobKey, stage: job.stage, unit: job.unit, state: job.state
    }]));
    return { ...state, title: baseline.title, tasks: baseline.tasks, events: db.prepare(
      'SELECT seq,at,kind,data FROM events WHERE run=? ORDER BY seq DESC LIMIT 100').all(run.id).reverse()
      .map(event => ({ ...event, data: JSON.parse(event.data) })) };
  }
  function common(run) {
    return { version: VERSION, runId: run.id, project: run.project, platform: run.platform, revision: run.revision,
      baseSha: run.baseline.baseSha, ...(run.candidateSha ? { candidateSha: run.candidateSha } : {}) };
  }
  function queue(run, stage, unit, args) {
    const key = randomUUID();
    run.jobs[key] = { stage, unit, state: 'QUEUED', request: {
      ...common(run), ...args, jobKey: key, serviceContract: run.contracts?.[stage]
    } };
    return key;
  }
  function expectedChecks(run) {
    return run.requiredChecks.filter(check => !['review', 'qa'].includes(check));
  }
  function dependencyCommits(run, task) {
    const deps = new Set();
    function add(key) {
      if (deps.has(key)) return;
      deps.add(key);
      run.baseline.tasks.find(item => item.id === key).dependsOn?.forEach(add);
    }
    task.dependsOn?.forEach(add);
    return run.order.filter(key => deps.has(key)).map(key => run.units[key])
      .filter(unit => unit.commit && unit.inputSha !== unit.commit).map(unit => unit.commit);
  }
  async function importComponent(bundleId, itemId) {
    const tool = service('ui');
    const result = await tool.call('export_component_snapshot', { bundleId, itemId });
    const refs = [result.ref, result.manifest.files.svg, result.manifest.files.ir, result.manifest.files.blueprint,
      result.manifest.files.baseline, result.manifest.files.handoff, ...Object.values(result.manifest.files.code),
      ...result.manifest.files.assets.map(asset => asset.ref), ...result.manifest.checks.map(check => check.report)].filter(Boolean);
    for (const ref of refs) {
      const parts = [];
      let offset = 0;
      do {
        const data = await tool.call('read_component_artifact', { sha256: ref.sha256, offset });
        requireThat(data.offset === offset && data.size <= 64 * 1024 * 1024 &&
          (data.nextOffset === null || (Number.isInteger(data.nextOffset) && data.nextOffset > offset)), 'Invalid component artifact chunk');
        parts.push(Buffer.from(data.base64, 'base64'));
        offset = data.nextOffset;
      } while (offset !== null);
      const bytes = Buffer.concat(parts);
      requireThat(hash(bytes) === ref.sha256, 'Exported component failed checksum');
      artifacts.put(ref.type, bytes);
    }
    return result;
  }
  function verifyComponents(baseline) {
    const componentChecks = [];
    const components = new Map((baseline.components || []).map(component => {
      const manifest = JSON.parse(artifacts.get(component.ref));
      requireThat(manifest.checks.some(check => check.check === 'component-schema' && check.status === 'PASS'),
        `Component ${component.id} did not pass IR schema validation`);
      componentChecks.push({ instance: component.id, name: manifest.name, ref: component.ref, checks: manifest.checks });
      const tree = JSON.parse(artifacts.get(manifest.files.ir)).root;
      const ids = new Set();
      function walk(node) {
        if (!node) return;
        ids.add(node.id);
        node.children?.forEach(walk);
      }
      walk(tree);
      return [component.id, ids];
    }));
    for (const behavior of baseline.behaviors) {
      for (const binding of behavior.ui.bindings || []) {
        requireThat(components.get(binding.instance)?.has(binding.node), `${behavior.id}: missing IR node ${binding.node}`);
      }
    }
    return componentChecks;
  }

  async function runArtifact(runId, ref, offset) {
    artifactRef(ref);
    const run = load(runId);
    const permitted = json([run.evidence, run.units, run.hold, run.componentChecks, run.stageAttempts]).includes(`"sha256":"${ref.sha256}"`);
    requireThat(permitted, 'Artifact is not referenced by this run');
    let data;
    try { data = artifacts.get(ref); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      for (const url of new Set(Object.values(run.endpoints))) {
        const peer = connect(url);
        const first = await peer.call('read_artifact', { ref }).catch(() => null);
        if (!first) continue;
        const buffers = [];
        let packet = first;
        let cursor = 0;
        do {
          requireThat(packet.offset === cursor && packet.size <= 64 * 1024 * 1024 &&
            (packet.nextOffset === null || (Number.isInteger(packet.nextOffset) && packet.nextOffset > cursor)), 'Invalid evidence chunk');
          buffers.push(Buffer.from(packet.base64, 'base64'));
          cursor = packet.nextOffset;
          if (cursor !== null) packet = await peer.call('read_artifact', { ref, offset: cursor });
        } while (cursor !== null);
        data = Buffer.concat(buffers);
        requireThat(hash(data) === ref.sha256, 'Evidence artifact checksum mismatch');
        artifacts.put(ref.type, data);
        break;
      }
    }
    requireThat(data && offset >= 0 && offset <= data.length, 'Evidence artifact or offset is unavailable');
    const end = Math.min(data.length, offset + 49152);
    return { ref, offset, size: data.length, nextOffset: end < data.length ? end : null,
      base64: data.subarray(offset, end).toString('base64') };
  }

  async function start({ draftId, version, approval, candidateSha }) {
    const frozen = await service('requirements').call('freeze_draft', { draftId, version, approval });
    const { baseline } = frozen;
    const { order, revision } = validateBaseline(baseline);
    requireThat(revision === approval && frozen.revision === revision, 'Requirements service returned a different baseline');
    requireThat(baseline.project === config.project && baseline.platform === config.platform, 'Project/platform mismatch');
    const componentChecks = verifyComponents(baseline);
    const profile = config.profile || 'delivery';
    requireThat(['delivery', 'candidate'].includes(profile), 'Unknown workflow profile');
    const requiredChecks = config.requiredChecks || [];
    requireThat(Array.isArray(requiredChecks) && requiredChecks.length &&
      new Set(requiredChecks).size === requiredChecks.length, 'Configure unique required checks');
    requiredChecks.forEach(check => id(check, 'check'));
    const phases = profile === 'delivery' ? ['implement', 'test', 'review', 'publish'] :
      ['test', ...(requiredChecks.includes('review') ? ['review'] : [])];
    const endpoints = Object.fromEntries(phases.map(stage => [stage, endpoint(stage)]));
    const contracts = {};
    for (const phase of phases) {
      const describe = await connect(endpoints[phase]).call('describe_stage');
      requireThat(describe.stage === phase && describe.version === VERSION &&
        describe.project === config.project && describe.platform === config.platform, `Incompatible ${phase} service`);
      contracts[phase] = describe.contract;
      if (phase === 'test') {
        requireThat(requiredChecks.filter(check => check !== 'review').every(check => describe.checks.includes(check)),
          'Selected test service does not advertise all required checks');
      }
    }
    if (profile === 'delivery') {
      requireThat(!candidateSha && config.target && requiredChecks.includes('review') &&
        requiredChecks.some(check => !['review', 'qa'].includes(check)), 'Delivery requires development, a target, test gates and review');
    } else requireThat(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(candidateSha || ''), 'Candidate profile needs a full SHA');
    if (requiredChecks.includes('functional')) requireThat(baseline.cases.some(test => test.check === 'functional'), 'No functional case approved');
    const runId = `run-${hash(json([draftId, revision, candidateSha || null, endpoints, contracts, requiredChecks, config.target || null])).slice(0, 24)}`;
    const old = db.prepare('SELECT data FROM runs WHERE id=?').get(runId);
    if (old) return display(JSON.parse(old.data));
    const run = {
      id: runId, draftId, revision, project: baseline.project, platform: baseline.platform,
      baseline, order, profile, endpoints, contracts, requiredChecks, target: config.target,
      componentChecks, phase: candidateSha ? 'test' : 'develop', paused: false, candidateSha,
      units: Object.fromEntries(order.map(key => [key, { state: 'READY', repairs: 0, attempts: [] }])), jobs: {}, evidence: []
    };
    save(run, 'APPROVED', { draftId, version, revision });
    return display(run);
  }

  function failStage(run, job, result) {
    const failedCases = (result.checks || []).flatMap(check => check.cases || []).filter(test => test.status === 'FAIL');
    const owners = new Set(failedCases.map(test => run.baseline.cases.find(item => item.id === test.id)?.owner).filter(Boolean));
    if (job.stage === 'review') {
      for (const finding of result.findings || []) {
        if (finding.severity !== 'blocking' || !finding.path) continue;
        const owner = run.baseline.tasks.find(task => task.paths.some(scope => finding.path === scope || finding.path.startsWith(`${scope}/`)));
        if (owner) owners.add(owner.id);
      }
    }
    run.hold = { stage: job.stage, status: result.status, code: result.code, result };
    if (run.profile !== 'delivery' || result.status !== 'FAIL' || owners.size !== 1) {
      run.paused = true;
      return;
    }
    const owner = [...owners][0];
    const unit = run.units[owner];
    if (unit.repairs >= (config.maxRepairs ?? 2)) {
      run.paused = true;
      return;
    }
    unit.repairs++;
    unit.failure = { status: result.status, cases: failedCases, findings: result.findings };
    unit.state = 'READY';
    for (const key of run.order) {
      const task = run.baseline.tasks.find(item => item.id === key);
      if ((task.dependsOn || []).some(dep => run.units[dep].state === 'READY')) {
        run.units[key].state = 'READY';
        run.units[key].rebase = true;
      }
    }
    run.candidateSha = undefined;
    run.evidence = [];
    run.hold = null;
    run.phase = 'develop';
  }

  function finish(run, key, snapshot) {
    const job = run.jobs[key];
    const result = snapshot.result || { status: 'UNAVAILABLE', code: snapshot.state };
    const wasStopped = job.state === 'STOPPING' || snapshot.state === 'CANCELED';
    delete run.jobs[key];
    if (!job.unit) {
      (run.stageAttempts ||= []).push({
        jobId: key, stage: job.request.operation || job.stage, candidateSha: job.request.candidateSha,
        status: result.status, result
      });
    }
    if (job.unit) {
      const unit = run.units[job.unit];
      unit.attempts.push({ jobId: key, result });
      if (result.sessionId || result.agent) unit.previous = { agent: result.agent, sessionId: result.sessionId };
      unit.state = !wasStopped && result.status === 'PASS' ? 'PASS' : 'HELD';
      unit.failure = unit.state === 'HELD' ? result : undefined;
      if (!wasStopped && unit.state === 'HELD' && result.status === 'UNAVAILABLE' && result.code !== 'QUOTA' &&
        (unit.infrastructureRetries || 0) < 1) {
        unit.infrastructureRetries = (unit.infrastructureRetries || 0) + 1;
        unit.state = 'READY';
      }
      if (unit.state === 'PASS') {
        unit.commit = result.candidateSha;
        unit.inputSha = result.inputSha;
        unit.rebase = false;
      }
    } else if (wasStopped) {
      run.paused = true;
      run.hold = { stage: job.stage, status: 'CANCELED' };
    } else if (job.stage === 'implement') {
      if (result.status === 'PASS') {
        run.candidateSha = result.candidateSha;
        run.phase = 'test';
      } else failStage(run, job, result);
    } else if (job.stage === 'test') {
      run.evidence = result.checks || [];
      const missing = verifyGate(common(run), run.evidence, run.requiredChecks.filter(check => check !== 'review'));
      if (run.requiredChecks.includes('functional') && result.status === 'PASS') {
        missing.push(...missingFunctionalCases(run.baseline.cases, run.evidence.filter(check =>
          check.status === 'PASS' && !verifyGate(common(run), [check], [check.check]).length)));
      }
      if (result.status === 'PASS' && !missing.length) run.phase = run.requiredChecks.includes('review') ? 'review' : 'complete';
      else if (result.status === 'UNAVAILABLE' && (run.testInfrastructureRetries || 0) < 1) {
        run.testInfrastructureRetries = (run.testInfrastructureRetries || 0) + 1;
      }
      else failStage(run, job, { ...result, status: result.status === 'PASS' ? 'NOT_RUN' : result.status, missing });
    } else if (job.stage === 'review') {
      if (result.check) run.evidence.push(result.check);
      if (result.status === 'PASS' && !verifyGate(common(run), run.evidence, run.requiredChecks).length) {
        run.phase = run.profile === 'delivery' ? 'publish' : 'complete';
      } else failStage(run, job, result);
    } else if (job.stage === 'publish') {
      if (result.status === 'PASS' && result.candidateSha === run.candidateSha) {
        run.pr = result;
        run.phase = 'complete';
      } else failStage(run, job, result);
    }
    save(run, 'ATTEMPT_FINISHED', { key, stage: job.stage, unit: job.unit, status: result.status, code: result.code });
  }

  async function progress(id) {
    for (const key of Object.keys(load(id).jobs)) {
      const run = load(id);
      const job = run.jobs[key];
      if (!job) continue;
      const remote = connect(run.endpoints[job.stage]);
      if (job.state === 'QUEUED' && run.paused) continue;
      try {
        if (job.state === 'QUEUED') {
          job.state = 'STARTING';
          save(run, 'DISPATCH', { key, stage: job.stage, unit: job.unit });
        }
        let outcome;
        if (job.state === 'STOPPING') {
          outcome = await remote.call('cancel', { jobId: key });
        } else {
          outcome = await remote.call(job.state === 'RUNNING' ? 'status' : 'start',
            job.state === 'RUNNING' ? { jobId: key } : { request: job.request });
        }
        const latest = load(id);
        const current = latest.jobs[key];
        if (!current) continue;
        if (['FINISHED', 'INTERRUPTED', 'CANCELED'].includes(outcome.state)) finish(latest, key, outcome);
        else if (current.state !== 'STOPPING' && current.state !== 'RUNNING') {
          current.state = 'RUNNING';
          save(latest);
        }
      } catch (error) {
        const latest = load(id);
        const current = latest.jobs[key];
        if (!current) continue;
        if (current.state === 'STOPPING' && /Unknown job/.test(error.message)) {
          finish(latest, key, { state: 'CANCELED', result: { status: 'CANCELED' } });
        } else if (current.error !== error.message) {
          current.error = error.message;
          save(latest, 'SERVICE_UNAVAILABLE', { key, error: error.message });
        }
      }
    }
    const run = load(id);
    if (run.paused || run.phase === 'complete') return;
    if (run.phase === 'develop') {
      for (const key of run.order) {
        const unit = run.units[key];
        const task = run.baseline.tasks.find(item => item.id === key);
        if (unit.state !== 'READY' || !(task.dependsOn || []).every(dep => run.units[dep].state === 'PASS')) continue;
        if (Object.keys(run.jobs).length >= (config.concurrency ?? 2)) break;
        unit.state = 'RUNNING';
        const behaviors = run.baseline.behaviors.filter(item => task.behaviors.includes(item.id));
        const instances = new Set(behaviors.flatMap(item => (item.ui.bindings || []).map(binding => binding.instance)));
        queue(run, 'implement', key, {
          task, dependencies: dependencyCommits(run, task), agent: unit.agent,
          previous: unit.previous, failure: unit.failure, rebase: unit.rebase,
          behaviors,
          cases: run.baseline.cases.filter(item => item.owner === key), openapi: run.baseline.openapi,
          components: (run.baseline.components || []).filter(component => instances.has(component.id)).map(component => ({
            ...component, manifest: JSON.parse(artifacts.get(component.ref)),
            source: endpoint('ui')
          }))
        });
        save(run, 'UNIT_QUEUED', { unit: key });
      }
      if (Object.keys(run.jobs).length === 0 && Object.values(run.units).every(unit => unit.state === 'PASS')) {
        run.phase = 'integrate';
        queue(run, 'implement', null, { operation: 'integrate',
          commits: run.order.map(key => run.units[key]).filter(unit => unit.commit !== unit.inputSha).map(unit => unit.commit) });
        save(run, 'INTEGRATION_QUEUED');
      }
      return;
    }
    if (Object.keys(run.jobs).length) return;
    if (run.phase === 'integrate') {
      queue(run, 'implement', null, { operation: 'integrate',
        commits: run.order.map(key => run.units[key]).filter(unit => unit.commit !== unit.inputSha).map(unit => unit.commit) });
    } else if (run.phase === 'test') {
      queue(run, 'test', null, { checks: expectedChecks(run), cases: run.baseline.cases });
    } else if (run.phase === 'review') {
      queue(run, 'review', null, { requiredChecks: run.requiredChecks.filter(check => check !== 'review'),
        evidence: run.evidence, behaviors: run.baseline.behaviors, agent: run.reviewAgent });
    } else if (run.phase === 'publish') {
      const missing = verifyGate(common(run), run.evidence, run.requiredChecks);
      const secret = process.env[config.publishGrantEnv || 'DELIVERY_PUBLISH_SECRET'];
      if (missing.length || !secret) {
        run.paused = true;
        run.hold = { stage: 'publish', status: 'NOT_RUN', missing, message: !secret ? 'Release signing secret is unavailable' : undefined };
        return save(run, 'PUBLISH_BLOCKED', run.hold);
      }
      const request = { ...common(run), target: run.target, evidence: run.evidence, title: run.baseline.title };
      queue(run, 'publish', null, { ...request, grant: grantFor(secret, request) });
    }
    save(run, 'STAGE_QUEUED', { phase: run.phase });
  }

  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      for (const row of db.prepare("SELECT id FROM runs WHERE json_extract(data,'$.phase') <> 'complete'").all()) {
        try { await progress(row.id); }
        catch (error) {
          const run = load(row.id);
          run.paused = true;
          run.hold = { status: 'UNAVAILABLE', message: error.message };
          save(run, 'WORKFLOW_ERROR', run.hold);
        }
      }
    } finally { ticking = false; }
  };
  const toolRunId = object({ runId: string }, ['runId']);
  const draftProps = { draftId: string, version: integer };
  const tools = {
    create_draft: tool('Create a requirements draft via the configured independent service.', object({ draft: record }, ['draft']),
      args => service('requirements').call('create_draft', args)),
    get_draft: tool('Read a requirements draft.', object(draftProps, ['draftId']), args => service('requirements').call('get_draft', args)),
    update_draft: tool('Edit the selected draft version.', object({ ...draftProps, draft: record }, ['draftId', 'version', 'draft']),
      args => service('requirements').call('update_draft', args)),
    validate_draft: tool('Preview the revision and task graph before human confirmation.', object({ draft: record }, ['draft']), ({ draft }) => {
      const compiled = validateBaseline(draft);
      verifyComponents(draft);
      return compiled;
    }),
    import_component: tool('Export and pin a UI Forge component and its content hashes.', object({ bundleId: string, itemId: string }, ['bundleId', 'itemId']),
      ({ bundleId, itemId }) => importComponent(bundleId, itemId)),
    approve_and_start: tool('Start exactly the human-approved draft revision.', object({ ...draftProps, approval: string, candidateSha: string },
      ['draftId', 'version', 'approval']), start),
    list_runs: tool('List resumable delivery runs.', object(), () => ({ runs: db.prepare('SELECT data FROM runs').all().map(row => {
      const run = JSON.parse(row.data);
      return { id: run.id, title: run.baseline.title, platform: run.platform, phase: run.phase, paused: run.paused };
    }) })),
    run_status: tool('Read the task graph, attempts, evidence and recent events.', toolRunId, ({ runId }) => display(load(runId))),
    read_run_artifact: tool('Read a verified artifact referenced by this run, including artifacts stored by independent stages.',
      object({ runId: string, ref: record, offset: integer }, ['runId', 'ref']), ({ runId, ref, offset = 0 }) => runArtifact(runId, ref, offset)),
    pause_run: tool('Pause new dispatches; running jobs may finish.', toolRunId, ({ runId }) => {
      const run = load(runId); run.paused = true; save(run, 'PAUSED'); return display(run);
    }),
    resume_run: tool('Resume the run with its current stage and approved revision.', toolRunId, ({ runId }) => {
      const run = load(runId); run.paused = false; run.hold = null; save(run, 'RESUMED'); return display(run);
    }),
    stop_attempt: tool('Stop a selected job and preserve its checkpoint.', object({ runId: string, jobId: string }, ['runId', 'jobId']), ({ runId, jobId }) => {
      const run = load(runId);
      const job = run.jobs[id(jobId, 'job ID')];
      requireThat(job, 'Unknown active job');
      if (job.state === 'QUEUED') finish(run, jobId, { state: 'CANCELED', result: { status: 'CANCELED' } });
      else { job.state = 'STOPPING'; save(run, 'STOP_REQUESTED', { jobId }); }
      return display(run);
    }),
    reassign: tool('Resume a held task with a configured Agent profile or change the held review profile.',
      object({ runId: string, unitId: string, agent: string }, ['runId', 'unitId', 'agent']), ({ runId, unitId, agent }) => {
        const run = load(runId);
        id(agent, 'agent profile');
        if (unitId === 'review' && run.phase === 'review' && run.paused && !Object.keys(run.jobs).length) {
          run.reviewAgent = agent; run.paused = false; run.hold = null;
        } else {
          const unit = run.units[id(unitId, 'unit ID')];
          requireThat(unit?.state === 'HELD', 'Wait for the current attempt to stop before reassigning');
          unit.agent = agent; unit.state = 'READY';
        }
        save(run, 'REASSIGNED', { unitId, agent }); return display(run);
      })
  };
  return { tools, tick };
}

module.exports = { createRunner };
