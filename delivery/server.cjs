#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { VERSION, requireThat, id, PLATFORMS, artifacts, revisionFor } = require('./protocol.cjs');
const { database, stageJobs } = require('./jobs.cjs');
const { serve, tool, object, string, record, integer } = require('./mcp.cjs');
const { requirementTools } = require('./requirements.cjs');

function parseConfig(configPath) {
  const filename = path.resolve(configPath);
  const raw = fs.readFileSync(filename, 'utf8');
  const config = /\.ya?ml$/i.test(filename) ? require('yaml').parse(raw) : JSON.parse(raw);
  const dir = path.dirname(filename);
  id(config.project, 'project');
  requireThat(PLATFORMS.includes(config.platform), 'Choose web or arkui in the project configuration');
  for (const property of ['repo', 'state', 'artifacts']) {
    if (config[property]) config[property] = path.resolve(dir, config[property]);
  }
  config.state ||= path.join(dir, '.delivery-state');
  for (const check of Object.values(config.checks || {})) {
    if (check.verifier) check.verifier = path.resolve(dir, check.verifier);
  }
  return config;
}

function stageTools(stage, config, database, blobs, state) {
  const implementations = {
    implement: () => require('./worker.cjs').worker(config, state, blobs),
    test: () => require('./testing.cjs').testing(config, state, blobs),
    review: () => require('./review.cjs').review(config, state, blobs),
    publish: () => require('./publish.cjs').gitHubPublisher(config)
  };
  requireThat(Object.hasOwn(implementations, stage), 'Unknown stage');
  const selectedSettings = {
    implement: [config.defaultAgent, config.agents],
    test: [config.checks, config.arkui, config.qaAgent, config.agents?.[config.qaAgent]],
    review: [config.reviewNeeds, config.reviewAgent, config.agents],
    publish: [config.github, config.requiredChecks]
  };
  const contract = revisionFor([stage, config.project, config.platform, config.repo, selectedSettings[stage]]);
  const jobs = stageJobs(database, implementations[stage]());
  const jobSchema = object({ jobId: string }, ['jobId']);
  return {
    describe_stage: tool('Describe this service and its configured checks.', object(), () => ({
      version: VERSION, stage, project: config.project, platform: config.platform, contract,
      checks: stage === 'test' ? [...Object.keys(config.checks || {}), ...(config.qaAgent ? ['qa'] : [])]
        : stage === 'review' ? ['review'] : []
    })),
    start: tool('Start this stage with an idempotent execution request.', object({ request: record }, ['request']), ({ request }) => {
      requireThat(!request.serviceContract || request.serviceContract === contract, 'Stage configuration changed after approval');
      return jobs.start(request);
    }),
    status: tool('Read status and evidence of a stage job.', jobSchema, ({ jobId }) => jobs.status(jobId)),
    cancel: tool('Stop a stage job and preserve its checkpoint.', jobSchema, ({ jobId }) => jobs.cancel(jobId))
  };
}

function claimProcess(state) {
  fs.mkdirSync(state, { recursive: true });
  const file = path.join(state, 'process.lock');
  try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = Number(fs.readFileSync(file, 'utf8'));
    let stale = Number.isSafeInteger(owner) && owner > 0;
    if (stale) {
      try { process.kill(owner, 0); stale = false; }
      catch (failure) { stale = failure.code === 'ESRCH'; }
    }
    requireThat(stale, 'This stage already has an owner for the configured state directory');
    fs.unlinkSync(file);
    fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
  }
  process.on('exit', () => {
    try {
      if (Number(fs.readFileSync(file, 'utf8')) === process.pid) fs.unlinkSync(file);
    } catch { /* the lock is best-effort on process exit */ }
  });
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { config: { type: 'string' }, port: { type: 'string' } }
  });
  const [stage] = positionals;
  requireThat(['requirements', 'implement', 'test', 'review', 'publish', 'workflow'].includes(stage) && values.config,
    'Usage: node delivery/server.cjs <requirements|implement|test|review|publish|workflow> --config project.json [--port 4180]');
  const config = parseConfig(values.config);
  const port = values.port === undefined ? undefined : Number(values.port);
  requireThat(port === undefined || (Number.isInteger(port) && port >= 0 && port <= 65535), 'Invalid port');
  requireThat(stage !== 'workflow' || port !== undefined, 'Run the workflow service independently with --port for durable execution');
  const state = path.join(config.state, stage);
  claimProcess(state);
  const db = database(state, 'delivery');
  const artifactRoot = config.artifacts || path.join(config.state, 'artifacts');
  const blobs = { ...artifacts(artifactRoot), root: artifactRoot };
  let tools, panel;
  if (stage === 'requirements') tools = requirementTools(db, blobs);
  else if (stage === 'workflow') {
    const runner = require('./runner.cjs').createRunner(db, config, blobs);
    tools = runner.tools;
    panel = require('./panel.cjs').panel(config);
    const timer = setInterval(() => runner.tick().catch(error => process.stderr.write(`${error.message}\n`)), config.tickMs || 500);
    timer.unref();
  } else tools = stageTools(stage, config, db, blobs, state);
  tools.read_artifact = tool('Read a chunk of an exported artifact.', object({ ref: record, offset: integer }, ['ref']),
    ({ ref, offset = 0 }) => {
      const bytes = blobs.get(ref);
      requireThat(offset >= 0 && offset <= bytes.length, 'Invalid artifact offset');
      const next = Math.min(bytes.length, offset + 49152);
      return { ref, offset, size: bytes.length, nextOffset: next < bytes.length ? next : null,
        base64: bytes.subarray(offset, next).toString('base64') };
    });
  serve(`${stage}-mcp`, tools, { port, panel });
}

if (require.main === module) {
  try { main(); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
module.exports = { parseConfig, stageTools };
