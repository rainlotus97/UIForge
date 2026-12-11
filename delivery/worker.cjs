const fs = require('node:fs');
const path = require('node:path');
const { VERSION, executionRequest, id, requireThat, isRecord, hash, writeAtomic } = require('./protocol.cjs');
const { runProcess } = require('./jobs.cjs');
const { git, worktree, assemble, changedFiles } = require('./git.cjs');
const { Client } = require('./mcp.cjs');

function parseAgent(output) {
  let sessionId;
  let message = output.trim();
  for (const line of output.split(/\r?\n/)) {
    try {
      const value = JSON.parse(line);
      sessionId = value.session_id || value.thread_id || sessionId;
      if (typeof value.result === 'string') message = value.result;
      if (value.type === 'item.completed' && value.item?.type === 'agent_message') message = value.item.text;
      if (value.structured_output) message = JSON.stringify(value.structured_output);
    } catch { /* stderr and plain-text CLI output are retained as evidence */ }
  }
  return { sessionId, message };
}

async function invokeAgent(config, profile, prompt, { cwd, signal, sessionId, readOnly = false, onSpawn }) {
  id(profile, 'agent profile');
  requireThat(Object.hasOwn(config.agents || {}, profile), `Agent profile is not configured: ${profile}`);
  const options = config.agents[profile];
  const command = options.command || options.provider;
  const common = options.args || [];
  let commandArgs;
  let input;
  if (options.provider === 'codex') {
    commandArgs = ['exec', '--json', '--sandbox', readOnly ? 'read-only' : 'workspace-write', ...common,
      ...(sessionId ? ['resume', sessionId] : []), '-'];
    input = prompt;
  } else if (options.provider === 'claude') {
    commandArgs = ['-p', '--output-format', 'json', '--permission-mode', readOnly ? 'plan' : 'acceptEdits', ...common,
      ...(sessionId ? ['--resume', sessionId] : []), prompt];
  } else {
    requireThat(!readOnly || options.readOnly === true, 'This profile is not configured for a read-only role');
    commandArgs = [...common, ...(sessionId && options.resumeArgs ? options.resumeArgs.map(arg => arg.replace('{session}', sessionId)) : [])];
    input = prompt;
  }
  const processResult = await runProcess(command, commandArgs, {
    cwd, signal, input, onSpawn, timeout: options.timeoutMs ?? 1200000
  });
  const parsed = parseAgent(processResult.stdout);
  const text = `${processResult.stdout}\n${processResult.stderr}`;
  return {
    ...parsed, log: text, code: processResult.code,
    limited: processResult.code !== 0 && /(?:rate.limit|usage limit|quota exceeded|hit your limit|too many requests|429)/i.test(text)
  };
}

function taskCard(request, inputSha, artifacts) {
  const compact = {
    runId: request.runId, task: request.task, inputSha, platform: request.platform,
    behaviors: request.behaviors, cases: request.cases, openapi: request.openapi, components: request.components,
    failure: request.failure
  };
  let contents = JSON.stringify(compact, null, 2);
  if (Buffer.byteLength(contents) > 8192) {
    const ref = artifacts.put('development/task-card', compact);
    contents = JSON.stringify({
      task: request.task, inputSha, failure: request.failure,
      fullTaskCard: `Read ${path.join(artifacts.root, ref.sha256)} for the full approved task card.`
    }, null, 2);
  }
  return ['Implement this approved task in the current Git worktree.',
    'Only edit paths assigned to this task. Leave your edits in the worktree for the runner to verify and commit.',
    'Keep the response to a short summary and the commands you ran.', contents].join('\n');
}

async function mountComponents(request, stateDir, artifacts) {
  if (!request.components?.length) return request;
  const directory = path.join(stateDir, 'task-inputs', id(request.jobKey, 'job key'));
  const components = [];
  for (const component of request.components) {
    const files = component.manifest.files;
    const client = new Client(component.source);
    const item = path.join(directory, id(component.id, 'component instance'));
    const local = {};
    for (const [name, ref] of [
      ['blueprint.json', files.blueprint], ['baseline.png', files.baseline], ['handoff.md', files.handoff],
      [request.platform === 'arkui' ? 'starter.ets' : 'starter.html', files.code[request.platform === 'arkui' ? 'arkui' : 'html']],
      ...files.assets.map(asset => [`asset-${path.basename(asset.name)}`, asset.ref])
    ]) {
      if (!ref) continue;
      let bytes;
      try { bytes = artifacts.get(ref); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const parts = [];
        let offset = 0;
        do {
          const chunk = await client.call('read_component_artifact', { sha256: ref.sha256, offset });
          requireThat(chunk.offset === offset && chunk.size <= 64 * 1024 * 1024 &&
            (chunk.nextOffset === null || (Number.isInteger(chunk.nextOffset) && chunk.nextOffset > offset)),
          'Invalid component artifact chunk');
          parts.push(Buffer.from(chunk.base64, 'base64'));
          offset = chunk.nextOffset;
        } while (offset !== null);
        bytes = Buffer.concat(parts);
        requireThat(hash(bytes) === ref.sha256, 'Component artifact checksum mismatch');
        artifacts.put(ref.type, bytes);
      }
      const filename = path.join(item, name);
      writeAtomic(filename, bytes);
      local[name] = filename;
    }
    components.push({ id: component.id, ref: component.ref, files: local, contract: component.manifest.componentContract });
  }
  return { ...request, components };
}

function worker(config, stateDir, artifacts) {
  const root = path.join(stateDir, 'worktrees');
  return async (raw, { signal }) => {
    const request = executionRequest(raw);
    requireThat(request.project === config.project && request.platform === config.platform, 'Project/platform mismatch');
    requireThat(config.repo, 'Repository is not configured');
    const runId = id(request.runId, 'run ID');
    const baseSha = request.baseSha;
    if (request.operation === 'integrate') {
      const directory = await worktree(config.repo, root, `join-${hash(request.jobKey).slice(0, 24)}`, baseSha, signal);
      try {
        const candidateSha = await assemble(directory, request.commits || [], signal);
        return { status: 'PASS', candidateSha };
      } catch (error) {
        if (signal.aborted) throw error;
        return { status: 'FAIL', code: 'INTEGRATION_CONFLICT', message: error.message };
      }
    }
    requireThat(isRecord(request.task) && request.task.paths?.length, 'Task write scope is required');
    const taskId = id(request.task.id, 'task');
    const dependencies = request.dependencies || [];
    const fingerprint = JSON.stringify([baseSha, dependencies]);
    const workerKey = `unit-${hash(`${runId}/${taskId}/${fingerprint}`).slice(0, 32)}`;
    const directory = await worktree(config.repo, root, workerKey, baseSha, signal);
    const marker = path.join(stateDir, `${workerKey}.json`);
    let checkpoint = fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) : null;
    if (checkpoint && checkpoint.fingerprint !== fingerprint) {
      // Preserve the existing attempt when upstream commits change during repair.
      return { status: 'REVIEW', code: 'UPSTREAM_CHANGED', message: 'Input commits changed; the existing worktree is preserved', worktree: directory };
    }
    if (!checkpoint) {
      const inputSha = await assemble(directory, dependencies, signal);
      checkpoint = { inputSha, fingerprint };
      writeAtomic(marker, JSON.stringify(checkpoint));
    }
    const provider = request.agent || config.defaultAgent;
    const previous = !request.rebase && request.previous?.agent === provider ? request.previous : null;
    const activeFile = path.join(stateDir, `${workerKey}.pid`);
    if (fs.existsSync(activeFile)) {
      const oldPid = Number(fs.readFileSync(activeFile, 'utf8'));
      let alive = Number.isSafeInteger(oldPid) && oldPid > 0;
      if (alive) {
        try { process.kill(oldPid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
      }
      requireThat(!alive, 'The previous writer still owns this worktree');
    }
    let result;
    try {
      result = await invokeAgent(config, provider, taskCard(await mountComponents(request, stateDir, artifacts), checkpoint.inputSha, artifacts), {
        cwd: directory, signal, sessionId: previous?.sessionId,
        onSpawn: pid => writeAtomic(activeFile, String(pid))
      });
    } catch (error) {
      if (!signal.aborted) throw error;
      const parsed = parseAgent(error.stdout || '');
      return { status: 'CANCELED', agent: provider, worktree: directory, sessionId: parsed.sessionId || previous?.sessionId,
        log: artifacts.put('development/log', Buffer.from([error.stdout, error.stderr].filter(Boolean).join('\n'))) };
    } finally { fs.rmSync(activeFile, { force: true }); }
    const state = {
      agent: provider, sessionId: result.sessionId || previous?.sessionId, worktree: directory,
      log: artifacts.put('development/log', Buffer.from(result.log)), message: result.message.slice(0, 2000)
    };
    if (result.code !== 0) return { ...state, status: 'UNAVAILABLE', code: result.limited ? 'QUOTA' : 'AGENT_EXIT' };
    const files = await changedFiles(directory, checkpoint.inputSha, signal);
    const outside = files.filter(file => !request.task.paths.some(scope => file === scope || file.startsWith(`${scope}/`)));
    if (outside.length) return { ...state, status: 'FAIL', code: 'WRITE_SCOPE', outside };
    // Fold any worker-made commits into a single contribution without altering the working files.
    await git(directory, ['reset', '--soft', checkpoint.inputSha], signal);
    await git(directory, ['add', '-A', '--', '.'], signal);
    if (files.length) await git(directory, ['commit', '-m', request.task.title], signal);
    const candidateSha = await git(directory, ['rev-parse', 'HEAD'], signal);
    return { ...state, status: 'PASS', candidateSha, files, version: VERSION, inputSha: checkpoint.inputSha };
  };
}

module.exports = { invokeAgent, worker };
