const http = require('node:http');
const options = require('./delivery-options.json');

let mode = 'off';
let revision = 1;
const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>告警设置</title>
<style>
body{font:16px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;background:#eff7f5;color:#183730;margin:0;padding:2rem}
main{margin:1rem auto;padding:1.5rem;max-width:29rem;background:white;border:1px solid #d7e6df;border-radius:.8rem}
button,select{font:inherit;padding:.25rem .55rem;margin-right:.4rem}button{cursor:pointer}
</style>
<main><h1>告警设置</h1><p data-testid="current">读取中</p>
<label>告警模式 <select data-testid="mode"><option value="off">关闭</option><option value="local">仅本地告警</option><option value="all">所有告警</option></select></label>
<p><button data-testid="save" disabled>保存</button><button data-testid="refresh">刷新设置</button></p>
<p data-testid="state" aria-live="polite">读取中</p></main>
<script>
const select = document.querySelector('select');
const current = document.querySelector('[data-testid=current]');
const state = document.querySelector('[data-testid=state]');
const save = document.querySelector('[data-testid=save]');
const modeName = { off: '关闭', local: '仅本地告警', all: '所有告警' };
let version;
function show(data) {
  version = data.revision;
  select.value = data.mode;
  current.textContent = '当前模式：' + modeName[data.mode];
  save.disabled = false;
}
async function refresh() {
  const data = await fetch('/api/settings').then(response => response.json());
  show(data);
  state.textContent = '可以保存';
}
document.querySelector('[data-testid=refresh]').onclick = refresh;
save.onclick = async () => {
  const response = await fetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: select.value${options.sendRevision ? ", revision: version" : ""} })
  });
  if (response.status === 409) {
    state.textContent = '设置已被其他客户端更新，请刷新后再保存';
    return;
  }
  if (!response.ok) {
    state.textContent = '保存失败';
    return;
  }
  show(await response.json());
  state.textContent = '已保存';
};
refresh();
</script>`;

function respond(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

http.createServer(async (req, res) => {
  if (req.url === '/api/settings' && req.method === 'PATCH') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let update;
    try { update = JSON.parse(Buffer.concat(chunks)); } catch { return respond(res, 400, { code: 'INVALID_BODY' }); }
    if (!['off', 'local', 'all'].includes(update?.mode)) return respond(res, 400, { code: 'INVALID_MODE' });
    if (options.checkRevision && update.revision !== revision) {
      return respond(res, 409, { code: 'SETTINGS_CHANGED', revision });
    }
    mode = update.mode;
    revision++;
    return respond(res, 200, { mode, revision });
  }
  if (req.url === '/api/settings') return respond(res, 200, { mode, revision });
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page);
}).listen(Number(process.argv[2]), '127.0.0.1');
