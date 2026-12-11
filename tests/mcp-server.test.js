const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const tmpStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ir2-mcp-test-'));
process.env.IR2_MCP_STORE_DIR = tmpStoreDir;

const store = require('../packages/mcp-server/store');
const { handleToolCall } = require('../packages/mcp-server/index');

test.after(() => {
  try {
    fs.rmSync(tmpStoreDir, { recursive: true, force: true });
  } catch (_) { }
});

test('MCP store and tool handlers assemble multi-SVG requirement bundle and filter by target language', () => {
  const saved = store.saveBundle({
    title: '系统重启与状态栏改版',
    reqLink: 'req://1024',
    notes: '点击状态栏重启按钮弹出确认弹窗',
    targetLang: 'html',
    items: [
      {
        id: 'ui_modal',
        name: '重启确认弹窗',
        notes: '包含确认与取消按钮',
        targetLang: 'html',
        viewport: { width: 420, height: 220 },
        blueprintJson: { root: { id: 'modal', type: 'Column' } },
        code: {
          html: '<div class="modal">重启App</div>',
          arkui: 'Column() { Text("重启App") }'
        },
        svgAssets: [{ id: 'icon_warn', content: '<svg></svg>' }]
      },
      {
        id: 'ui_bar',
        name: '顶部状态栏',
        notes: '展示连接状态',
        targetLang: 'html',
        viewport: { width: 820, height: 74 },
        blueprintJson: { root: { id: 'bar', type: 'Row' } },
        code: {
          html: '<header class="bar">OK</header>'
        }
      }
    ]
  });

  assert.ok(saved.shortId.startsWith('R-'));
  assert.equal(saved.items.length, 2);

  const listRes = handleToolCall('list_requirements', { status: 'pending' });
  const listText = listRes.content[0].text;
  assert.match(listText, /系统重启与状态栏改版/);
  assert.match(listText, /重启确认弹窗/);
  assert.match(listText, /顶部状态栏/);

  const bundleRes = handleToolCall('get_requirement_bundle', {
    query: '#1',
    target_lang: 'html',
    mark_in_progress: true
  });
  const bundleText = bundleRes.content[0].text;
  assert.match(bundleText, /req:\/\/1024/);
  assert.match(bundleText, /<div class="modal">重启App<\/div>/);
  assert.doesNotMatch(bundleText, /Column\(\) \{ Text/);
  assert.match(bundleText, /in_progress/);

  const itemRes = handleToolCall('get_ui_item', { query: '顶部状态栏' });
  assert.match(itemRes.content[0].text, /<header class="bar">OK<\/header>/);

  const statusRes = handleToolCall('update_requirement_status', { query: saved.shortId, status: 'completed' });
  assert.match(statusRes.content[0].text, /completed/);
});

test('MCP stdio server responds to initialize, tools/list, and tools/call over JSON-RPC', async () => {
  const serverPath = path.resolve(__dirname, '../packages/mcp-server/index.js');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, IR2_MCP_STORE_DIR: tmpStoreDir },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const responses = [];
  let stdoutBuf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop();
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_requirements', arguments: {} } });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP stdio timeout')), 5000);
    const check = setInterval(() => {
      if (responses.length >= 3) {
        clearTimeout(timer);
        clearInterval(check);
        resolve();
      }
    }, 30);
  });

  child.kill();
  assert.equal(responses[0].result.serverInfo.name, 'ui-forge');
  const exportedNames = responses[1].result.tools.map(tool => tool.name);
  assert.ok(exportedNames.includes('list_requirements'));
  assert.ok(exportedNames.includes('export_component_snapshot'));
  assert.ok(exportedNames.includes('read_component_artifact'));
  assert.match(responses[2].result.content[0].text, /系统重启与状态栏改版/);
});

test('component snapshots retain old bytes when UI Forge source is edited', () => {
  const source = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
  const item = {
    id: 'immutable_card', name: 'Card', rawSvg: source,
    irJson: { root: { id: 'card' }, componentContract: { props: [], callbacks: [] } },
    blueprintJson: { tree: { id: 'card' } }, viewport: { width: 10, height: 10 }
  };
  const saved = store.saveBundle({ title: 'Snapshot', items: [item] });
  const query = { bundleId: saved.id, itemId: item.id };
  const exportTool = () => handleToolCall('export_component_snapshot', query).structuredContent;
  const before = exportTool();
  assert.equal(exportTool().ref.sha256, before.ref.sha256);
  assert.equal(before.manifest.checks.find(check => check.check === 'component-runtime').status, 'NOT_RUN');
  assert.equal(before.manifest.checks.find(check => check.check === 'component-schema').status, 'FAIL');
  store.saveItemToBundle(saved.id, { ...item, rawSvg: source.replace('rect', 'path') });
  assert.notEqual(exportTool().ref.sha256, before.ref.sha256);
  const chunk = handleToolCall('read_component_artifact', { sha256: before.manifest.files.svg.sha256 }).structuredContent;
  assert.equal(Buffer.from(chunk.base64, 'base64').toString('utf8'), source);
});

test('MCP App ui:// resource and open_ui_forge / app_* tools follow SEP-1865 + Antigravity spec', () => {
  const { processJsonRpcRequest } = require('../packages/mcp-server/index');
  const initRes = processJsonRpcRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.ok(initRes.result.capabilities.resources);

  const listRes = processJsonRpcRequest({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
  const resItem = listRes.result.resources.find(r => r.uri === 'ui://ui-forge/workbench.html');
  assert.ok(resItem);
  assert.equal(resItem.mimeType, 'text/html;profile=mcp-app');

  const readRes = processJsonRpcRequest({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://ui-forge/workbench.html' } });
  assert.equal(readRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(readRes.result.contents[0].text, /<!DOCTYPE html>/i);

  const openRes = handleToolCall('open_ui_forge', {});
  assert.ok(Array.isArray(openRes.structuredContent.bundles));
});

test('Store supports incremental saveItemToBundle, updateBundleMeta, readItemPayload, and SSE/HTTP MCP server', async () => {
  const b = store.saveItemToBundle(null, {
    id: 'item_a',
    name: '登录框',
    notes: '含账号密码输入',
    targetLang: 'html',
    rawSvg: '<svg width="100" height="50"></svg>',
    irJson: { root: { id: 'box', type: 'Box' } }
  }, { title: '登录需求', reqLink: 'https://req.example/1' });

  assert.equal(b.items.length, 1);

  const b2 = store.saveItemToBundle(b.id, {
    id: 'item_b',
    name: '错误提示条',
    notes: '密码错误时展示',
    targetLang: 'html',
    rawSvg: '<svg width="200" height="30"></svg>',
    irJson: { root: { id: 'toast', type: 'Row' } }
  });
  assert.equal(b2.items.length, 2);

  const loaded = store.readItemPayload(b.id, 'item_a');
  assert.equal(loaded.rawSvg, '<svg width="100" height="50"></svg>');
  assert.equal(loaded.irDoc.root.id, 'box');

  const updatedMeta = store.updateBundleMeta(b.id, { status: 'in_progress', notes: '整体登录流程' });
  assert.equal(updatedMeta.status, 'in_progress');
  assert.equal(updatedMeta.notes, '整体登录流程');

  // Test HTTP /mcp Streamable HTTP + /sse + /message on startDevServer
  const http = require('http');
  const { startServer } = require('../scripts/serve');
  const srv = await startServer(0);
  const { port } = srv.address();

  try {
    // 1) POST /mcp
    const mcpResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_requirements', arguments: {} } })
    }).then(r => r.json());
    assert.match(mcpResp.result.content[0].text, /登录需求/);

    // 2) GET /sse + POST /message
    await new Promise((resolve, reject) => {
      let timer;
      const done = (err) => {
        if (timer) clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const req = http.get(`http://127.0.0.1:${port}/sse`, (res) => {
        let sseData = '';
        let posted = false;
        res.setEncoding('utf8');
        res.on('data', async (chunk) => {
          sseData += chunk;
          const epMatch = sseData.match(/event: endpoint\ndata: ([^\n]+)/);
          if (epMatch && !posted) {
            posted = true;
            try {
              const postRes = await fetch(`http://127.0.0.1:${port}${epMatch[1].trim()}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'initialize', params: {} })
              });
              assert.equal(postRes.status, 202);
            } catch (e) {
              req.destroy();
              done(e);
            }
          }
          if (sseData.includes('"id":11') && sseData.includes('ui-forge')) {
            req.destroy();
            done();
          }
        });
      });
      req.on('error', (err) => {
        if (err && err.code !== 'ECONNRESET') done(err);
      });
      timer = setTimeout(() => { req.destroy(); done(new Error('SSE timeout')); }, 4000);
    });
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('ArkUI innerShadow, heterogeneous repeater guard, badge icon guard, and MCP summary mode', () => {
  const ArkUiEmitter = require('../packages/emitters/arkui-emitter');
  const LayoutNormalizer = require('../packages/ir2-core/layout-normalizer');
  const L1Extractor = require('../packages/ir2-core/l1-extractor');

  // 1) ArkUI must NOT emit .shadow() for inner shadow
  const irInner = {
    meta: { schemaVersion: '2.2.0', viewport: { width: 320, height: 120 } },
    assets: {},
    root: {
      id: 'row_btns',
      type: 'Row',
      layout: { boundingBox: { x: 0, y: 0, width: 320, height: 60 }, gap: 12 },
      children: [
        {
          id: 'btn_reboot',
          type: 'Box',
          layout: { boundingBox: { x: 0, y: 0, width: 100, height: 40 } },
          style: { fills: [{ type: 'solid', color: { value: '#2F3340' } }] },
          children: [{ id: 't1', type: 'Text', layout: { boundingBox: { x: 20, y: 10, width: 60, height: 20 } }, text: { content: '重启', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } }]
        },
        {
          id: 'btn_cancel',
          type: 'Box',
          layout: { boundingBox: { x: 112, y: 0, width: 100, height: 40 } },
          style: {
            fills: [{ type: 'solid', color: { value: '#152544' } }],
            shadows: [{ type: 'inner', x: -10, y: -11, blur: 16, color: { value: 'rgba(26, 117, 255, 0.5)' } }]
          },
          children: [{ id: 't2', type: 'Text', layout: { boundingBox: { x: 132, y: 10, width: 60, height: 20 } }, text: { content: '取消', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } }]
        }
      ]
    }
  };

  // 2) Heterogeneous buttons must NOT be folded into a repeater
  const repeaters = LayoutNormalizer.foldRepeatedSubtrees(irInner.root);
  assert.equal(repeaters.length, 0);

  // 3) ArkUI code must not use outer .shadow() for inner shadow
  const ets = ArkUiEmitter.emitArkUI(irInner, { scaleMode: 'proportional' });
  assert.doesNotMatch(ets, /^\s*\.shadow\(/m);
  assert.match(ets, /\[IR2 innerShadow\]/);
  assert.match(ets, /\.clip\(true\)/);

  // 4) Circular warning "!" icon (outer circle + inner bar + inner dot) must NOT be treated as outlined text
  const warnIconD = 'M16 0 C24.8 0 32 7.2 32 16 C32 24.8 24.8 32 16 32 C7.2 32 0 24.8 0 16 C0 7.2 7.2 0 16 0 Z M14.5 7 H17.5 V19 H14.5 Z M14.5 22 H17.5 V25 H14.5 Z';
  assert.equal(L1Extractor.isOutlinedTextPath(warnIconD, { width: 32, height: 32 }), false);

  // 5) MCP summary mode omits full blueprint/code while preserving semantic intent (texts + innerShadow caveat)
  const saved = store.saveBundle({
    title: '弹窗测试',
    targetLang: 'arkui',
    items: [{
      id: 'modal_1',
      name: '二次确认弹窗',
      targetLang: 'arkui',
      blueprintJson: {
        tree: {
          id: 'root',
          type: 'Column',
          children: [
            { id: 't_title', type: 'Text', text: { content: '重启App', style: { fontSize: 18, fontWeight: 600 } } },
            { id: 'btn_c', type: 'Box', style: { shadows: [{ type: 'inner', x: -10, y: -11, blur: 16, color: { value: 'rgba(26,117,255,0.5)' } }] } }
          ]
        }
      },
      code: { arkui: ets }
    }]
  });
  const summaryRes = handleToolCall('get_requirement_bundle', { query: saved.shortId, detail_level: 'summary' });
  const summaryTxt = summaryRes.content[0].text;
  assert.match(summaryTxt, /重启App/);
  assert.match(summaryTxt, /inner 内阴影/);
  assert.doesNotMatch(summaryTxt, /struct Ir2Component/);
});
