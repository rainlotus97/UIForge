#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { git } = require('../git.cjs');
const { body, Client, send } = require('../mcp.cjs');
const { drafts } = require('./demo/draft.cjs');

const { values } = parseArgs({ options: { port: { type: 'string', default: '4180' }, auto: { type: 'boolean' } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('请使用 --port 指定有效的端口');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ir2-demo-'));
const repo = path.join(root, 'project');
const remote = path.join(root, 'local-remote.git');
const configFile = path.join(root, 'project.json');
const environment = { ...process.env, IR2_DEMO_RELEASE_GRANT: randomUUID(), IR2_DEMO_API_TOKEN: randomUUID() };
const children = new Set();
let github;
let stopping = false;

function shutdown() {
  if (stopping) return;
  stopping = true;
  github?.close();
  github?.closeAllConnections();
  children.forEach(child => child.kill());
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', shutdown);

async function stage(name, listen = 0) {
  const child = spawn(process.execPath, [path.resolve(__dirname, '../server.cjs'), name, '--config', configFile, '--port', String(listen)],
    { env: environment, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return new Promise((resolve, reject) => {
    let log = '';
    child.stderr.setEncoding('utf8').on('data', data => {
      log += data;
      const address = log.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
      if (address) resolve(address[0]);
    });
    child.once('error', reject);
    child.once('exit', code => { if (!stopping) reject(new Error(`${name} 启动失败 (${code})\n${log}`)); });
  });
}

async function portForBrowser() {
  const socket = http.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const selected = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return selected;
}

const encode = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
async function localPullRequests() {
  const prs = [];
  const base = '/repos/demo/alert-settings/pulls';
  function save() { fs.writeFileSync(path.join(root, 'local-pull-requests.json'), JSON.stringify(prs, null, 2)); }
  github = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method === 'GET' && /^\/pull\/\d+$/.test(url.pathname)) {
        const pr = prs.find(value => value.html_url.endsWith(url.pathname));
        if (!pr) return send(res, 404, { message: '本地 PR 尚未生成' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本地演练 Draft PR</title><main style="margin:3rem auto;max-width:54rem;font:16px/1.65 system-ui;padding:1rem"><p>本地演练 · Draft PR #${pr.number}</p><h1>${encode(pr.title)}</h1><p>目标分支 ${encode(pr.base)}</p><pre style="white-space:pre-wrap">${encode(pr.body)}</pre></main>`);
      }
      if (req.headers.authorization !== `Bearer ${environment.IR2_DEMO_API_TOKEN}`) return send(res, 401, { message: 'Unauthorized' });
      if (url.pathname === base && req.method === 'GET') {
        return send(res, 200, prs.filter(pr => `demo:${pr.head.ref}` === url.searchParams.get('head') &&
          pr.base === url.searchParams.get('base')));
      }
      if (url.pathname === base && req.method === 'POST') {
        const input = await body(req);
        if (!/^codex\/run-[a-f0-9]+$/.test(input.head) || input.base !== 'main' || input.draft !== true) {
          return send(res, 400, { message: 'Invalid local release' });
        }
        if (prs.some(pr => pr.head.ref === input.head)) return send(res, 422, { message: 'Draft PR already exists' });
        const sha = await git(remote, ['rev-parse', `refs/heads/${input.head}`]);
        const number = prs.length + 1;
        const pr = { ...input, number, head: { ref: input.head, sha }, html_url: `http://127.0.0.1:${github.address().port}/pull/${number}` };
        prs.push(pr);
        save();
        return send(res, 201, pr);
      }
      if (req.method === 'PATCH' && url.pathname.startsWith(`${base}/`)) {
        const pr = prs[Number(url.pathname.slice(base.length + 1)) - 1];
        if (!pr) return send(res, 404, { message: 'Unknown local PR' });
        pr.body = (await body(req)).body;
        pr.head.sha = await git(remote, ['rev-parse', `refs/heads/${pr.head.ref}`]);
        save();
        return send(res, 200, pr);
      }
      return send(res, 404, { message: 'Not found' });
    } catch (error) { return send(res, 500, { message: error.message }); }
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  return `http://127.0.0.1:${github.address().port}`;
}

async function main() {
  fs.mkdirSync(repo);
  fs.copyFileSync(path.join(__dirname, 'demo', 'host.cjs'), path.join(repo, 'host.cjs'));
  fs.writeFileSync(path.join(repo, 'delivery-options.json'), '{"sendRevision":false,"checkRevision":false}\n');
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', '演练基线：现有告警设置']);
  const baseSha = await git(repo, ['rev-parse', 'HEAD']);
  await git(root, ['init', '--bare', remote]);
  await git(repo, ['remote', 'add', 'origin', remote]);
  await git(repo, ['push', 'origin', 'HEAD:main']);
  const browserPort = await portForBrowser();
  const agent = path.join(__dirname, 'demo', 'agent.cjs');
  const config = {
    project: 'alert-settings-demo', platform: 'web', profile: 'delivery', target: 'main', repo,
    state: path.join(root, 'state'), defaultAgent: 'demo-developer', qaAgent: 'demo-qa', reviewAgent: 'demo-review',
    requiredChecks: ['build', 'functional', 'qa', 'review'], reviewNeeds: ['build', 'functional', 'qa'],
    agents: Object.fromEntries(['developer', 'qa', 'review'].map(role => [`demo-${role}`, {
      command: process.execPath, args: [agent, role], readOnly: role !== 'developer'
    }])),
    checks: {
      build: { command: ['node', '--check', 'host.cjs'] },
      functional: { mode: 'web', origin: `http://127.0.0.1:${browserPort}`, start: ['node', 'host.cjs', '{port}'] }
    },
    publishGrantEnv: 'IR2_DEMO_RELEASE_GRANT',
    github: {
      target: 'main', repository: 'demo/alert-settings', api: await localPullRequests(),
      testRemote: await git(repo, ['remote', 'get-url', '--push', 'origin']),
      grantEnv: 'IR2_DEMO_RELEASE_GRANT', tokenEnv: 'IR2_DEMO_API_TOKEN'
    }
  };
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  config.stages = Object.fromEntries(await Promise.all(['requirements', 'implement', 'test', 'review', 'publish']
    .map(async name => [name, await stage(name)])));
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
  const endpoint = await stage('workflow', port);
  const panel = new URL('/', endpoint);
  const client = new Client(endpoint);
  const { original, evolved } = drafts(baseSha);
  const first = await client.call('create_draft', { draft: original });
  const second = await client.call('update_draft', { draftId: first.draftId, version: first.draftVersion, draft: evolved });
  panel.searchParams.set('draft', second.draftId);
  const summary = { panel: panel.href, mcp: endpoint, draftId: second.draftId, draftVersion: second.draftVersion, root };
  const summaryFile = path.resolve(__dirname, '../../reports/delivery-demo/latest.json');
  fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
  const saveSummary = () => fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + '\n');
  saveSummary();
  console.log(`打开演练面板：${panel.href}\n草案：保存告警模式 → 新增版本冲突保护。\n查看上一版，然后选择「校验并预览」和「确认并执行」。\n临时工作区：${root}`);
  if (!values.auto) return;
  const preview = await client.call('validate_draft', { draft: evolved });
  const run = await client.call('approve_and_start', { draftId: second.draftId, version: second.draftVersion, approval: preview.revision });
  panel.searchParams.delete('draft');
  panel.searchParams.set('run', run.id);
  summary.run = panel.href;
  saveSummary();
  console.log(`已启动演练：${summary.run}`);
  while (!stopping) {
    const status = await client.call('run_status', { runId: run.id });
    if (status.phase === 'complete') {
      summary.pr = status.pr.url;
      summary.attempts = status.units.settings.attempts.length;
      summary.checks = status.evidence.map(({ check, status }) => ({ check, status }));
      saveSummary();
      console.log(`演练完成：${status.pr.url}，开发尝试 ${summary.attempts} 次。`);
      return;
    }
    if (status.paused) throw new Error(JSON.stringify(status.hold));
    await delay(500);
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; shutdown(); });
