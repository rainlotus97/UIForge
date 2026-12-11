const path = require('node:path');
const { executionRequest, evidence, requireThat, verifyGate } = require('./protocol.cjs');
const { git, worktree, removeWorktree, commitExists } = require('./git.cjs');
const { runProcess } = require('./jobs.cjs');
const { invokeAgent } = require('./worker.cjs');

function review(config, stateDir, artifacts) {
  return async (raw, { key, signal }) => {
    const request = executionRequest(raw, true);
    requireThat(request.project === config.project && request.platform === config.platform, 'Project/platform mismatch');
    await commitExists(config.repo, request.baseSha, signal);
    const directory = await worktree(config.repo, path.join(stateDir, 'candidates'), key, request.candidateSha, signal);
    try {
      const evidenceGaps = verifyGate(request, request.evidence || [], config.reviewNeeds || request.requiredChecks || []);
      const lint = await runProcess('git', ['diff', '--check', request.baseSha, request.candidateSha], { cwd: directory, signal });
      const findings = lint.code ? [{ severity: 'blocking', summary: lint.stdout.trim() || lint.stderr.trim() }] : [];
      const diff = await git(directory, ['diff', '--stat', request.baseSha, request.candidateSha], signal);
      let status = findings.length ? 'FAIL' : 'REVIEW';
      const agent = request.agent || config.reviewAgent;
      let log;
      if (agent && !findings.length) {
        const instructions = [
          'Review the current read-only Git checkout against the approved behavior and evidence. Use git diff to inspect needed files.',
          'Return only JSON {"status":"PASS"|"FAIL"|"REVIEW","findings":[{"severity":"blocking"|"note","path":"...","line":1,"summary":"...","behavior":"optional id"}]}.',
          JSON.stringify({
            base: request.baseSha, candidate: request.candidateSha, diff, required: request.behaviors,
            evidence: (request.evidence || []).map(check => ({ check: check.check, status: check.status })), evidenceGaps
          })
        ].join('\n');
        const answer = await invokeAgent(config, agent, instructions, { cwd: directory, signal, readOnly: true });
        log = artifacts.put('review/log', Buffer.from(answer.log));
        if (answer.limited) return { status: 'UNAVAILABLE', code: 'QUOTA', agent, evidenceGaps, log };
        let report;
        try { report = JSON.parse(answer.message); } catch { report = null; }
        if (answer.code === 0 && ['PASS', 'FAIL', 'REVIEW'].includes(report?.status) && Array.isArray(report.findings) &&
          report.findings.every(row => row && ['blocking', 'note'].includes(row.severity) && typeof row.summary === 'string')) {
          findings.push(...report.findings);
          status = findings.some(row => row.severity === 'blocking') ? 'FAIL' : report.status;
        } else status = 'UNAVAILABLE';
      }
      if (!agent && !findings.length) findings.push({ severity: 'note', summary: 'Independent review agent is not configured' });
      if (status === 'PASS' && evidenceGaps.length) status = 'REVIEW';
      const result = evidence(request, 'review', status, { agent, findings, evidenceGaps, log });
      return { status, check: result, findings, evidenceGaps };
    } finally { await removeWorktree(config.repo, directory); }
  };
}

module.exports = { review };
