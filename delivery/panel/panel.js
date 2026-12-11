'use strict';
const $ = key => document.getElementById(key);
const node = (tag, content, className) => {
  const value = document.createElement(tag);
  if (content !== undefined) value.textContent = content;
  if (className) value.className = className;
  return value;
};
const url = new URL(window.location.href);
const labels = {
  develop: '开发', integrate: '集成', test: '测试', review: '评审', publish: '发布', complete: '完成',
  PASS: '通过', FAIL: '失败', REVIEW: '待确认', NOT_RUN: '未执行', UNAVAILABLE: '环境或服务不可用',
  CANCELED: '已停止', READY: '就绪', RUNNING: '运行中', HELD: '等待处理', STOPPING: '停止中', QUEUED: '待派发'
};
let current = url.searchParams.get('run');
let project;
let draftVersion;
let approved;
let lastRuns, lastDetail;
let loading = false;
let sequence = 0;

async function call(name, args = {}) {
  const response = await fetch('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method: 'tools/call', params: { name, arguments: args } }) });
  const data = await response.json();
  if (!response.ok || data.error || data.result?.isError) throw new Error(data.result?.content?.[0]?.text || data.error?.message || data.error || '请求失败');
  return data.result.structuredContent;
}
function report(error) { $('error').textContent = error ? error.message : ''; $('error').hidden = !error; }
function button(label, action, primary = false) {
  const element = node('button', label, primary ? 'primary' : undefined);
  element.type = 'button';
  element.addEventListener('click', async () => {
    element.disabled = true;
    try { await action(); report(null); } catch (error) { report(error); }
    finally { element.disabled = false; }
  });
  return element;
}
function choose(id) {
  current = id;
  url.searchParams.delete('draft');
  url.searchParams.set('run', id);
  history.replaceState(null, '', url);
  lastDetail = undefined;
  lastRuns = undefined;
  void refresh();
}
function disclosure(title, value) {
  const element = node('details');
  element.append(node('summary', title), node('pre', JSON.stringify(value, null, 2), 'code'));
  return element;
}
function artifactButton(title, ref, target) {
  return button(title, async () => {
    const chunks = [];
    const runId = current;
    let offset = 0;
    do {
      const chunk = await call('read_run_artifact', { runId, ref, offset });
      chunks.push(Uint8Array.from(atob(chunk.base64), char => char.charCodeAt(0)));
      offset = chunk.nextOffset;
    } while (offset !== null);
    target.querySelector('.attachment')?.remove();
    if (ref.type === 'image/png') {
      const image = node('img', undefined, 'attachment');
      const address = URL.createObjectURL(new Blob(chunks, { type: ref.type }));
      image.alt = title;
      image.onload = image.onerror = () => URL.revokeObjectURL(address);
      image.src = address;
      target.append(image);
    } else {
      const data = await new Blob(chunks).text();
      target.append(node('pre', data, 'attachment code'));
    }
  });
}
function reassignment(run, unit) {
  const form = node('div', undefined, 'actions');
  const select = node('select');
  select.setAttribute('aria-label', '接力 Agent');
  project.agents.forEach(agent => {
    const choice = node('option', agent);
    choice.value = agent;
    select.append(choice);
  });
  const assign = button('指定接力', async () => {
    await call('reassign', { runId: run.id, unitId: unit, agent: select.value });
    await refresh();
  });
  if (!select.options.length) assign.disabled = true;
  form.append(select, assign);
  return form;
}
function render(run) {
  const detail = $('detail');
  detail.replaceChildren();
  const header = node('header', undefined, 'header-card');
  header.append(node('p', [run.platform, run.target, run.id].filter(Boolean).join(' · '), 'muted code'),
    node('h1', run.title || run.id), node('p', `${labels[run.phase]} · ${run.paused ? '已暂停派发' : '自动推进'}`, 'phase'));
  if (run.hold) header.append(disclosure('待处理或最近阶段结果', run.hold));
  const controls = node('div', undefined, 'actions');
  if (run.phase !== 'complete') controls.append(button(run.paused ? '恢复派发' : '暂停后续派发', async () => {
    await call(run.paused ? 'resume_run' : 'pause_run', { runId: run.id });
    await refresh();
  }, true));
  if (run.phase === 'review' && run.paused && !Object.keys(run.jobs).length) controls.append(reassignment(run, 'review'));
  if (run.pr?.url && /^https?:\/\//.test(run.pr.url)) {
    const link = node('a', `Draft PR #${run.pr.number}`);
    link.href = run.pr.url;
    controls.append(link);
  }
  header.append(controls, node('p', `基线 ${run.revision.slice(0, 12)}${run.candidateSha ? ' · 候选 ' + run.candidateSha.slice(0, 12) : ''}`, 'muted code'));
  detail.append(header);
  const grid = node('div', undefined, 'grid');
  const tasks = node('section', undefined, 'block');
  tasks.append(node('h2', '任务与依赖'));
  if (run.profile === 'candidate') tasks.append(node('p', '使用已有候选提交', 'muted'));
  else run.order.forEach(key => {
    const task = run.tasks.find(item => item.id === key);
    const unit = run.units[key];
    const item = node('section', undefined, 'item');
    item.append(node('h3', `${key} · ${task.title}`),
      node('p', [labels[unit.state] || unit.state, unit.agent || unit.previous?.agent, unit.failure?.code].filter(Boolean).join(' · ')),
      node('p', `依赖 ${(task.dependsOn || []).join(', ') || '无'} · 已尝试 ${unit.attempts.length} 次`, 'muted'));
    if (unit.state === 'HELD') item.append(reassignment(run, key));
    if (unit.attempts.length) item.append(disclosure('尝试和工作区', unit.attempts));
    tasks.append(item);
  });
  const proof = node('section', undefined, 'block');
  proof.append(node('h2', '执行与证据'));
  for (const component of run.componentChecks || []) {
    const item = node('div', undefined, 'item');
    item.append(node('h3', `组件快照 · ${component.name || component.instance}`));
    for (const check of component.checks) {
      item.append(node('p', `${check.check} · ${labels[check.status] || check.status}`, 'muted'));
      if (check.report) item.append(artifactButton('查看组件报告', check.report, item));
    }
    proof.append(item);
  }
  Object.entries(run.jobs).forEach(([jobId, job]) => {
    const item = node('div', undefined, 'item section-head');
    item.append(node('span', `${job.unit || labels[job.stage] || job.stage} · ${labels[job.state] || job.state}`), button('停止当前尝试', async () => {
      await call('stop_attempt', { runId: run.id, jobId });
      await refresh();
    }));
    proof.append(item);
  });
  run.requiredChecks.forEach(check => {
    const rows = run.evidence.filter(row => row.check === check);
    const status = rows.at(-1)?.status ?? 'NOT_RUN';
    const item = node('div', undefined, 'item');
    item.append(node('p', `${check} · ${labels[status] || status}`, status === 'PASS' ? 'phase' : 'muted'));
    if (rows.length) {
      item.append(disclosure('证据和用例', rows));
      const latest = rows.at(-1);
      const links = node('div', undefined, 'actions');
      if (latest.log) links.append(artifactButton('查看日志', latest.log, item));
      if (latest.report) links.append(artifactButton('查看报告', latest.report, item));
      Object.entries(latest.images || {}).forEach(([name, ref]) => links.append(artifactButton(name, ref, item)));
      (latest.cases || []).filter(test => test.screenshot).forEach(test =>
        links.append(artifactButton(`${test.id} 截图`, test.screenshot, item)));
      if (links.childNodes.length) item.append(links);
    }
    proof.append(item);
  });
  for (const attempt of (run.stageAttempts || []).filter(item => item.status !== 'PASS').slice(-10).reverse()) {
    const item = node('div', undefined, 'item');
    item.append(node('p', `历史尝试 · ${labels[attempt.stage] || attempt.stage} · ${labels[attempt.status] || attempt.status}`, 'warn'));
    if (attempt.candidateSha) item.append(node('small', attempt.candidateSha.slice(0, 12), 'code'));
    item.append(disclosure('上一次未通过的证据', attempt.result));
    const screenshots = (attempt.result.checks || []).flatMap(check => check.cases || []).filter(test => test.screenshot);
    for (const test of screenshots) item.append(artifactButton(`${test.id} 截图`, test.screenshot, item));
    proof.append(item);
  }
  const historyPanel = node('section', undefined, 'block');
  historyPanel.append(node('h2', '时间线'));
  run.events.slice(-20).reverse().forEach(event => {
    const item = node('div', undefined, 'item');
    item.append(node('p', `${new Date(event.at).toLocaleTimeString()} · ${event.kind}`, 'code'));
    if (Object.keys(event.data).length) item.append(disclosure('详细记录', event.data));
    historyPanel.append(item);
  });
  grid.append(tasks, proof, historyPanel);
  detail.append(grid);
}
async function refresh() {
  if (loading) return;
  loading = true;
  try {
    const response = await call('list_runs');
    const runKey = JSON.stringify([response.runs, current]);
    if (lastRuns !== runKey) {
      lastRuns = runKey;
      $('runs').replaceChildren(...response.runs.map(run => {
        const view = button(run.title || run.id, () => choose(run.id));
        view.setAttribute('aria-current', String(current === run.id));
        view.append(node('small', `${run.platform} · ${run.paused ? '已暂停' : labels[run.phase]}`));
        return view;
      }));
      if (!response.runs.length) $('runs').append(node('p', '暂无运行', 'muted'));
    }
    if (current && response.runs.some(run => run.id === current)) {
      const run = await call('run_status', { runId: current });
      const key = JSON.stringify(run);
      if (key !== lastDetail) { lastDetail = key; render(run); }
    }
    $('connection').textContent = '已连接';
  } catch (error) { $('connection').textContent = '连接异常'; report(error); }
  finally { loading = false; }
}
function draftBody() { return JSON.parse($('draft-json').value); }
function invalidate() { approved = null; $('draft-start').disabled = true; }
function describeDraft(result) {
  const summary = node('section', undefined, 'item');
  const draft = result.draft;
  summary.append(node('h3', `第 ${result.draftVersion} 版 · ${draft.title || '未命名草案'}`));
  for (const behavior of draft.behaviors || []) {
    summary.append(node('p', behavior.requirement), node('small', behavior.flow));
  }
  const cases = node('ul');
  for (const test of draft.cases || []) cases.append(node('li', test.expected));
  if (cases.children.length) summary.append(cases);
  return summary;
}
function loadDraft(result) {
  $('draft-id').value = result.draftId;
  draftVersion = result.draftVersion;
  $('draft-json').value = JSON.stringify(result.draft, null, 2);
  $('draft-info').textContent = '';
  $('draft-summary').replaceChildren(describeDraft(result));
  $('draft-prior').replaceChildren();
  $('draft-history').hidden = draftVersion <= 1;
  invalidate();
}
function action(key, callback) {
  $(key).addEventListener('click', async () => {
    try { await callback(); report(null); } catch (error) { report(error); }
  });
}
action('draft-toggle', () => { $('draft-panel').hidden = false; });
action('draft-close', () => { $('draft-panel').hidden = true; });
action('draft-load', async () => {
  loadDraft(await call('get_draft', { draftId: $('draft-id').value.trim() }));
});
action('draft-history', async () => {
  const previous = await call('get_draft', { draftId: $('draft-id').value.trim(), version: draftVersion - 1 });
  $('draft-prior').replaceChildren(describeDraft(previous));
});
['draft-json', 'draft-id', 'candidate'].forEach(key => $(key).addEventListener('input', invalidate));
$('draft-id').addEventListener('input', () => {
  draftVersion = undefined;
  $('draft-history').hidden = true;
  $('draft-summary').replaceChildren();
  $('draft-prior').replaceChildren();
});
$('draft-form').addEventListener('submit', async event => {
  event.preventDefault();
  try {
    const draftId = $('draft-id').value.trim();
    const draft = draftBody();
    if (draftId && draftVersion === undefined) throw new Error('请先载入草案，再保存修改');
    const result = draftId ? await call('update_draft', { draftId, version: draftVersion, draft }) : await call('create_draft', { draft });
    loadDraft(result);
    $('draft-info').textContent = `已保存第 ${draftVersion} 版`;
    report(null);
  } catch (error) { report(error); }
});
action('draft-validate', async () => {
  const result = await call('validate_draft', { draft: draftBody() });
  const stored = await call('get_draft', { draftId: $('draft-id').value.trim() });
  const storedResult = await call('validate_draft', { draft: stored.draft });
  if (result.revision !== storedResult.revision) throw new Error('请先保存草案修改');
  approved = { draftId: stored.draftId, version: stored.draftVersion, approval: result.revision };
  $('draft-info').textContent = `基线 ${result.revision.slice(0, 12)} · ${project.platform} · ${result.order.join(' → ')} · ${project.checks.join(', ')}`;
  $('draft-start').disabled = false;
});
action('draft-start', async () => {
  if (!approved) return;
  const sha = $('candidate').value.trim();
  const run = await call('approve_and_start', { ...approved, ...(sha ? { candidateSha: sha } : {}) });
  $('draft-panel').hidden = true;
  invalidate();
  choose(run.id);
});

fetch('/project').then(response => response.json()).then(async value => {
  project = value;
  $('candidate-field').hidden = project.profile !== 'candidate';
  $('project').textContent = [project.name, project.platform, project.target].filter(Boolean).join(' · ');
  $('draft-json').value = JSON.stringify({ version: 'delivery/v1', project: project.name, platform: project.platform,
    title: '', baseSha: '', behaviors: [], cases: [], tasks: [] }, null, 2);
  const draftId = url.searchParams.get('draft');
  if (draftId) {
    $('draft-panel').hidden = false;
    $('draft-editor').open = false;
    loadDraft(await call('get_draft', { draftId }));
  }
  return refresh();
}).then(() => setInterval(refresh, 1500)).catch(report);
