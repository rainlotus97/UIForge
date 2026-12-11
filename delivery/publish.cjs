const { createHmac, timingSafeEqual } = require('node:crypto');
const { requireThat, id, executionRequest, json, verifyGate } = require('./protocol.cjs');
const { git, commitExists } = require('./git.cjs');

function grantFor(secret, request) {
  const claims = {
    project: request.project, runId: request.runId, revision: request.revision, platform: request.platform,
    target: request.target, candidateSha: request.candidateSha, evidence: request.evidence
  };
  return createHmac('sha256', secret).update(json(claims)).digest('hex');
}

function gitHubPublisher(config) {
  return async (raw, { signal }) => {
    const request = executionRequest(raw, true);
    const settings = config.github || {};
    requireThat(request.project === config.project && request.platform === config.platform &&
      request.target === settings.target, 'Project/platform/target mismatch');
    const runId = id(request.runId, 'run ID');
    requireThat(typeof settings.repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(settings.repository), 'Configure the GitHub repository');
    requireThat(Array.isArray(config.requiredChecks) && config.requiredChecks.includes('review') &&
      config.requiredChecks.some(check => check !== 'review'), 'Configure mandatory test and review gates');
    const missing = verifyGate(request, request.evidence || [], config.requiredChecks);
    if (missing.length) return { status: 'NOT_RUN', code: 'MISSING_EVIDENCE', missing };
    const secret = process.env[settings.grantEnv || 'DELIVERY_PUBLISH_SECRET'];
    requireThat(secret && /^[a-f0-9]{64}$/.test(request.grant || '') &&
      timingSafeEqual(Buffer.from(grantFor(secret, request)), Buffer.from(request.grant)), 'A valid release grant is required');
    await commitExists(config.repo, request.candidateSha, signal);
    await git(config.repo, ['check-ref-format', '--branch', request.target], signal);
    const branch = `codex/${runId}`;
    requireThat(branch !== request.target, 'Publication branch must differ from the target');
    const remote = settings.remote || 'origin';
    const remoteUrl = await git(config.repo, ['remote', 'get-url', '--push', remote], signal);
    const allowed = [`https://github.com/${settings.repository}.git`, `https://github.com/${settings.repository}`,
      `git@github.com:${settings.repository}.git`, `ssh://git@github.com/${settings.repository}.git`];
    requireThat(allowed.includes(remoteUrl) || (settings.api && settings.testRemote === remoteUrl &&
      /^http:\/\/127\.0\.0\.1:\d+$/.test(settings.api)), 'Push remote does not match the configured repository');
    const token = process.env[settings.tokenEnv || 'DELIVERY_GITHUB_TOKEN'];
    requireThat(token, 'GitHub API credentials are unavailable');
    const api = settings.api || 'https://api.github.com';
    requireThat(api === 'https://api.github.com' || /^http:\/\/127\.0\.0\.1:\d+$/.test(api), 'Invalid API endpoint');
    const call = async (route, init = {}) => {
      const response = await fetch(`${api}/repos/${settings.repository}${route}`, {
        ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json' }
      });
      const data = await response.json();
      requireThat(response.ok, `GitHub HTTP ${response.status}: ${data.message || 'request failed'}`);
      return data;
    };
    const head = encodeURIComponent(`${settings.repository.split('/')[0]}:${branch}`);
    const lookup = () => call(`/pulls?state=open&head=${head}&base=${encodeURIComponent(request.target)}`);
    let [pr] = await lookup();
    if (pr?.head?.sha !== request.candidateSha) {
      const old = (await git(config.repo, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], signal)).split(/\s/)[0];
      await git(config.repo, ['push', `--force-with-lease=refs/heads/${branch}:${old}`, remote,
        `${request.candidateSha}:refs/heads/${branch}`], signal);
    }
    const body = [
      `Delivery run: ${runId}`, `Revision: ${request.revision}`, `Candidate: ${request.candidateSha}`, `Platform: ${request.platform}`,
      '', ...request.evidence.map(check => `- ${check.check}: ${check.status}${check.report ? ` (${check.report.sha256})` : ''}`)
    ].join('\n');
    if (!pr) {
      try {
        pr = await call('/pulls', { method: 'POST', body: JSON.stringify({ title: request.title || `Delivery ${runId}`,
          head: branch, base: request.target, body, draft: true }) });
      } catch (error) {
        [pr] = await lookup();
        if (!pr) throw error;
      }
    } else if (pr.body !== body) {
      pr = await call(`/pulls/${pr.number}`, { method: 'PATCH', body: JSON.stringify({ body }) });
    }
    return { status: 'PASS', candidateSha: request.candidateSha, url: pr.html_url, number: pr.number, branch };
  };
}

module.exports = { grantFor, gitHubPublisher };
