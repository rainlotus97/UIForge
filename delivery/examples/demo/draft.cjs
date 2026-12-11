const { VERSION } = require('../../protocol.cjs');

const operation = { decision: 'change', operations: ['getSettings', 'saveSettings'], enums: ['AlertMode'] };
const ui = { kind: 'modify_page', route: '/' };

function drafts(baseSha) {
  const original = {
    version: VERSION, project: 'alert-settings-demo', platform: 'web', baseSha, title: '告警设置：保存模式',
    openapi: {
      openapi: '3.1.0', info: { title: '告警设置', version: '1.0.0' },
      components: { schemas: { AlertMode: { type: 'string', enum: ['off', 'local', 'all'] } } },
      paths: { '/api/settings': {
        get: { operationId: 'getSettings', responses: { 200: { description: '当前模式' } } },
        patch: {
          operationId: 'saveSettings',
          requestBody: { required: true, content: { 'application/json': {
            schema: { type: 'object', properties: { mode: { $ref: '#/components/schemas/AlertMode' } }, required: ['mode'] }
          } } },
          responses: { 200: { description: '设置已保存' }, 400: { description: '告警模式无效' } }
        }
      } }
    },
    behaviors: [{ id: 'save-mode', requirement: '用户可以修改告警模式并保存。', flow: '读取当前设置 → 选择模式 → 保存 → 重新打开页面，仍显示保存后的值。',
      api: { ...operation, decision: 'reuse' }, ui, cases: ['save-and-reopen'] }],
    cases: [{ id: 'save-and-reopen', check: 'functional', owner: 'settings', expected: '保存「所有告警」后重新进入页面，仍显示「所有告警」。',
      steps: [
        { action: 'text', testId: 'current', value: '当前模式：关闭' },
        { action: 'select', testId: 'mode', value: 'all' },
        { action: 'click', testId: 'save' },
        { action: 'text', testId: 'state', value: '已保存' },
        { action: 'reload' },
        { action: 'text', testId: 'current', value: '当前模式：所有告警' }
      ] }],
    tasks: [{ id: 'settings', title: '交付告警设置保存流程', behaviors: ['save-mode'], paths: ['delivery-options.json'], dependsOn: [] }]
  };
  const evolved = structuredClone(original);
  evolved.title = '告警设置：防止两个客户端覆盖彼此修改';
  const save = evolved.openapi.paths['/api/settings'].patch;
  evolved.openapi.info.version = '2.0.0';
  evolved.openapi.paths['/api/settings'].get.responses['200'].description = '当前模式和版本号';
  const request = save.requestBody.content['application/json'].schema;
  request.properties.revision = { type: 'integer', minimum: 1 };
  request.required.push('revision');
  save.responses['409'] = { description: 'SETTINGS_CHANGED，所提交版本已过期，保留服务端已保存的值' };
  evolved.behaviors.push({
    id: 'reject-stale-save', requirement: '已有另一个客户端成功保存时，旧页面的保存请求应返回 409。保留用户尚未提交的选择，提示刷新。',
    flow: 'A 读取设置 → B 保存「仅本地告警」→ A 提交旧版本 → 保留 A 的本地选择 → A 刷新后读取 B 已保存的模式。',
    api: operation, ui, cases: ['stale-save-protected']
  });
  evolved.cases.push({
    id: 'stale-save-protected', check: 'functional', owner: 'settings',
    expected: 'A 看见冲突提示，旧提交返回 409，服务端仍保留 B 的值。A 刷新后看到 B 的模式。',
    steps: [
      { action: 'text', testId: 'current', value: '当前模式：所有告警' },
      { action: 'response', method: 'PATCH', path: '/api/settings', body: { mode: 'local', revision: 2 }, status: 200, field: 'mode', value: 'local' },
      { action: 'select', testId: 'mode', value: 'off' },
      { action: 'click', testId: 'save' },
      { action: 'text', testId: 'state', value: '设置已被其他客户端更新，请刷新后再保存' },
      { action: 'value', testId: 'mode', value: 'off' },
      { action: 'response', method: 'PATCH', path: '/api/settings', body: { mode: 'off', revision: 2 }, status: 409, field: 'code', value: 'SETTINGS_CHANGED' },
      { action: 'response', path: '/api/settings', status: 200, field: 'mode', value: 'local' },
      { action: 'click', testId: 'refresh' },
      { action: 'text', testId: 'current', value: '当前模式：仅本地告警' }
    ]
  });
  evolved.tasks[0].title = '实现版本校验和页面冲突提示';
  evolved.tasks[0].behaviors.push('reject-stale-save');
  return { original, evolved };
}

module.exports = { drafts };
