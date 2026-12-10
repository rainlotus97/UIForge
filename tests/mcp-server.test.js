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
  assert.equal(responses[0].result.serverInfo.name, 'ir2-workbench-mcp');
  assert.equal(responses[1].result.tools.length, 4);
  assert.match(responses[2].result.content[0].text, /系统重启与状态栏改版/);
});
