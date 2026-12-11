const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { id, requireThat, executionRequest, evidence, existingInside, verifyGate, missingFunctionalCases } = require('./protocol.cjs');
const { runProcess } = require('./jobs.cjs');
const { git, worktree, removeWorktree } = require('./git.cjs');
const { invokeAgent } = require('./worker.cjs');

function execute(command, context, variables = {}) {
  requireThat(Array.isArray(command) && command.length && command.every(part => typeof part === 'string'), 'Trusted command configuration is missing');
  const [exe, ...args] = command.map(part => part.replace(/\{([a-zA-Z]+)\}/g, (pattern, name) =>
    Object.hasOwn(variables, name) ? variables[name] : pattern));
  return runProcess(exe === 'node' ? process.execPath : exe, args, context);
}

async function webCases(spec, cases, context, artifacts) {
  const { chromium } = require('playwright-core');
  const origin = new URL(spec.origin);
  requireThat(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname), 'Use a loopback test origin');
  const reachable = () => fetch(origin, { signal: AbortSignal.timeout(500) }).then(() => true, () => false);
  requireThat(!(await reachable()), 'Test port is already occupied');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  context.signal.addEventListener('abort', cancel, { once: true });
  let stopped;
  const server = execute(spec.start, { ...context, signal: controller.signal, timeout: 600000 }, { port: origin.port })
    .then(value => { stopped = value.stderr || 'Web process exited'; }).catch(error => { stopped = error.message; });
  let browser;
  function url(relative) {
    const target = new URL(relative, origin);
    requireThat(target.origin === origin.origin, 'Test must use the configured origin');
    return target.href;
  }
  try {
    for (let retry = 0; !(await reachable()); retry++) {
      requireThat(!stopped && retry < 49, stopped || 'Web server did not become ready');
      await delay(200, undefined, { signal: context.signal });
    }
    let failure;
    const locations = spec.browserExecutable ? [{ executablePath: spec.browserExecutable }]
      : [{ channel: 'msedge' }, { channel: 'chrome' }, {}];
    for (const settings of locations) {
      try { browser = await chromium.launch({ ...settings, headless: true }); break; }
      catch (error) { failure = error; }
    }
    if (!browser) throw failure;
    const reports = [];
    for (const test of cases) {
      requireThat(Array.isArray(test.steps) && test.steps.some(step => ['text', 'visible', 'value', 'response'].includes(step.action)),
        `${test.id}: a browser assertion is required`);
      const page = await browser.newPage();
      page.setDefaultTimeout(3500);
      try {
        await page.goto(origin.href);
        for (const step of test.steps) {
          if (context.signal.aborted) throw new Error('Canceled');
          const locator = step.testId && page.getByTestId(step.testId);
          switch (step.action) {
            case 'go': await page.goto(url(step.path)); break;
            case 'click': await locator.click(); break;
            case 'fill': await locator.fill(step.value); break;
            case 'select': await locator.selectOption(step.value); break;
            case 'reload': await page.reload(); break;
            case 'text':
              await page.waitForFunction(({ testId, value }) => [...document.querySelectorAll('[data-testid]')]
                .some(node => node.dataset.testid === testId && node.innerText.trim() === value), step);
              break;
            case 'visible': await locator.waitFor({ state: 'visible' }); break;
            case 'value': requireThat(await locator.inputValue() === step.value, `Expected value: ${step.value}`); break;
            case 'response': {
              const method = step.method || 'GET';
              requireThat(['GET', 'PATCH'].includes(method), `Unsupported test request method: ${method}`);
              const response = await page.request.fetch(url(step.path), { method,
                ...(method === 'PATCH' && step.body !== undefined ? { data: step.body } : {}),
                maxRedirects: 0 });
              requireThat(response.status() === step.status, `Expected HTTP ${step.status}`);
              if (step.field) requireThat((await response.json())[step.field] === step.value, `Unexpected response field: ${step.field}`);
              break;
            }
            default: throw new Error(`Unknown browser step: ${step.action}`);
          }
        }
        reports.push({ id: test.id, status: 'PASS' });
      } catch (error) {
        const screenshot = await page.screenshot({ timeout: 3500 }).catch(() => null);
        reports.push({ id: test.id, status: 'FAIL', summary: error.message,
          ...(screenshot ? { screenshot: artifacts.put('image/png', screenshot) } : {}) });
      } finally { await page.close(); }
    }
    return { status: reports.every(test => test.status === 'PASS') ? 'PASS' : 'FAIL', cases: reports };
  } finally {
    if (browser) await browser.close();
    controller.abort();
    context.signal.removeEventListener('abort', cancel);
    await server;
  }
}

async function prepareArkUI(spec, context, output, artifacts) {
  requireThat(spec && typeof spec.device === 'string' && /^[a-zA-Z0-9.:_-]+$/.test(spec.device), 'Configure an explicit ArkUI target');
  requireThat(/^[a-zA-Z0-9_.]+$/.test(spec.bundle || '') && /^[a-zA-Z0-9_.]+$/.test(spec.ability || ''), 'Configure bundle and ability');
  const listed = await execute(['hdc', 'list', 'targets'], context);
  requireThat(listed.code === 0 && listed.stdout.split(/\r?\n/).map(line => line.trim()).includes(spec.device), 'Configured ArkUI device is unavailable');
  const built = await execute(spec.build, context, { output });
  if (built.code !== 0) return { failure: built };
  const hap = existingInside(context.cwd, spec.hap);
  const hapRef = artifacts.put('application/vnd.openharmony.hap', fs.readFileSync(hap));
  const installed = await execute(['hdc', '-t', spec.device, 'install', '-r', hap], context);
  requireThat(installed.code === 0 && /success/i.test(installed.stdout), `HAP install failed: ${installed.stdout} ${installed.stderr}`);
  const launched = await execute(['hdc', '-t', spec.device, 'shell', 'aa', 'start', '-a', spec.ability, '-b', spec.bundle], context);
  requireThat(launched.code === 0 && /success/i.test(launched.stdout), `Ability start failed: ${launched.stdout} ${launched.stderr}`);
  return { hap: hapRef, device: spec.device };
}

async function visual(spec, context, output, artifacts, device) {
  const candidate = context.cwd;
  const args = [spec.verifier, '--platform', device ? 'ohos' : 'web',
    '--ir', existingInside(candidate, spec.ir), '--truth', existingInside(candidate, spec.truth), '--out', output, '--midscene', 'off',
    ...(device ? ['--device', device.device] : ['--html', existingInside(candidate, spec.html)])];
  const data = await execute(['node', ...args], context);
  requireThat(fs.existsSync(path.join(output, 'report.json')), data.stderr || 'Visual verifier emitted no report');
  const report = JSON.parse(fs.readFileSync(path.join(output, 'report.json'), 'utf8'));
  requireThat(['PASS', 'REVIEW', 'FAIL'].includes(report.status) &&
    data.code === ({ PASS: 0, FAIL: 1, REVIEW: 3 })[report.status], 'Visual report and exit code disagree');
  const images = Object.fromEntries(['actual', 'diff', 'truth'].filter(name => fs.existsSync(path.join(output, `${name}.png`)))
    .map(name => [name, artifacts.put('image/png', fs.readFileSync(path.join(output, `${name}.png`)))]));
  return { status: report.status, report: artifacts.put('visual/report', report), images };
}

function testing(config, stateDir, artifacts) {
  let deviceBusy = false;
  return async (raw, { key, signal }) => {
    const request = executionRequest(raw, true);
    requireThat(request.project === config.project && request.platform === config.platform, 'Project/platform mismatch');
    const usesDevice = request.platform === 'arkui';
    requireThat(!usesDevice || !deviceBusy, 'Device is busy');
    if (usesDevice) deviceBusy = true;
    let directory;
    let finalResult;
    const checks = [];
    const requested = request.checks || Object.keys(config.checks || {});
    let device;
    try {
      directory = await worktree(config.repo, path.join(stateDir, 'candidates'), key, request.candidateSha, signal);
      const context = { cwd: directory, signal };
      requireThat(await git(directory, ['rev-parse', 'HEAD'], signal) === request.candidateSha &&
        !(await git(directory, ['status', '--porcelain'], signal)), 'Test checkout is not the clean candidate');
      for (const check of requested) {
        id(check, 'check');
        const spec = Object.hasOwn(config.checks || {}, check) ? config.checks[check] : null;
        const approved = (request.cases || []).filter(test => test.check === check);
        const output = path.join(stateDir, 'reports', key, check);
        fs.mkdirSync(output, { recursive: true });
        try {
          let result;
          if (!spec) result = { status: 'NOT_RUN', summary: 'No configured executor' };
          else if (spec.mode === 'web') {
            requireThat(request.platform === 'web' && approved.length, 'No approved Web cases');
            result = await webCases(spec, approved, context, artifacts);
          } else {
            if (usesDevice && ['arkui', 'visual'].includes(spec.mode)) {
              device ??= await prepareArkUI(config.arkui, context, output, artifacts);
            }
            if (device?.failure) result = { status: 'FAIL', summary: 'HAP build failed',
              log: artifacts.put('test/log', Buffer.from(device.failure.stderr || device.failure.stdout)) };
            else if (spec.mode === 'visual') result = await visual(spec, context, output, artifacts, device);
            else if (spec.mode === 'arkui' && spec.installOnly === true) result = { status: 'PASS', hap: device.hap };
            else {
              const data = await execute(spec.command, context, { output, device: device?.device || '' });
              result = { status: data.code === 0 ? 'PASS' : 'FAIL', exitCode: data.code,
                log: artifacts.put('test/log', Buffer.from(`${data.stdout}\n${data.stderr}`)) };
              if (check === 'functional' || approved.length) {
                requireThat(approved.length && spec.report, 'Approved cases and an executor report are required');
                const report = JSON.parse(fs.readFileSync(existingInside(output, spec.report), 'utf8'));
                requireThat(Array.isArray(report.cases), 'Executor report has no cases');
                result.cases = approved.map(test => {
                  const matches = report.cases.filter(row => row.id === test.id);
                  return matches.length === 1 && ['PASS', 'FAIL'].includes(matches[0].status)
                    ? { id: test.id, status: matches[0].status, summary: matches[0].summary } : { id: test.id, status: 'NOT_RUN' };
                });
                if (result.cases.some(test => test.status === 'FAIL')) result.status = 'FAIL';
                else if (result.status === 'PASS' && result.cases.some(test => test.status === 'NOT_RUN')) result.status = 'NOT_RUN';
              }
            }
          }
          if (check === 'functional' && result.status === 'PASS' &&
            missingFunctionalCases(approved, [{ check, cases: result.cases }]).length) {
            result = { ...result, status: 'NOT_RUN', summary: 'Approved functional case evidence is missing' };
          }
          checks.push(evidence(request, check, result.status, { ...result, ...(device?.hap ? { hap: device.hap } : {}) }));
        } catch (error) {
          if (signal.aborted) throw error;
          checks.push(evidence(request, check, 'UNAVAILABLE', { summary: error.message }));
        }
        if (checks.at(-1).status !== 'PASS') break;
      }
      for (const check of requested.filter(check => !checks.some(row => row.check === check))) {
        checks.push(evidence(request, check, 'NOT_RUN', { summary: 'An earlier gate stopped execution' }));
      }
      if (config.qaAgent && !verifyGate(request, checks, requested).length) {
        const prompt = 'Independently verify these cases and evidence. Return JSON with status PASS or FAIL, summary and optional failure caseId.';
        const qa = await invokeAgent(config, config.qaAgent, `${prompt}\n${JSON.stringify({ cases: request.cases, checks })}`, {
          cwd: directory, signal, readOnly: true
        });
        let report;
        try { report = JSON.parse(qa.message); } catch { report = {}; }
        checks.push(evidence(request, 'qa', qa.code === 0 && ['PASS', 'FAIL'].includes(report.status) ? report.status : 'UNAVAILABLE',
          { summary: report.summary, cases: report.caseId ? [{ id: report.caseId, status: 'FAIL' }] : [], log: artifacts.put('test/qa-log', Buffer.from(qa.log)) }));
      }
      requireThat(await git(directory, ['rev-parse', 'HEAD'], signal) === request.candidateSha &&
        !(await git(directory, ['diff', '--name-only', 'HEAD'], signal)), 'A test command modified the tracked candidate');
      const missing = verifyGate(request, checks, [...requested, ...(config.qaAgent ? ['qa'] : [])]);
      const rejected = checks.find(check => check.status === 'FAIL') || checks.find(check => check.status !== 'PASS');
      finalResult = { status: missing.length ? rejected?.status || 'NOT_RUN' : 'PASS', checks, missing };
      return finalResult;
    } finally {
      try {
        if (directory) await removeWorktree(config.repo, directory);
      } catch (error) {
        if (finalResult) finalResult.cleanupWarning = error.message;
        else process.stderr.write(`Test checkout cleanup: ${error.message}\n`);
      }
      finally { if (usesDevice) deviceBusy = false; }
    }
  };
}

module.exports = { testing };
