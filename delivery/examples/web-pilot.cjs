const http = require('node:http');

let mode = 'off';
const broken = process.env.PILOT_BROKEN === 'yes';
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Alert settings</title>
<main><h1>Alert settings</h1><label>Mode <select data-testid="mode"><option>off</option><option>local</option><option>all</option></select></label>
<button data-testid="save">Save</button><p data-testid="state" aria-live="polite">Ready</p></main>
<script>
const mode = document.querySelector('select');
const state = document.querySelector('[data-testid=state]');
fetch('/api/settings').then(r => r.json()).then(data => { mode.value = data.mode; });
document.querySelector('button').onclick = async () => {
  const response = await fetch('/api/settings', { method: 'PATCH', body: JSON.stringify({ mode: mode.value }) });
  state.textContent = response.ok ? 'Saved' : 'Save failed';
};
</script>`;

http.createServer(async (req, res) => {
  if (req.url === '/api/settings' && req.method === 'PATCH') {
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const update = JSON.parse(Buffer.concat(chunks));
    if (!['off', 'local', 'all'].includes(update.mode)) { res.writeHead(400); return res.end(); }
    if (!broken) mode = update.mode;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ mode }));
  }
  if (req.url === '/api/settings') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ mode }));
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  return res.end(html);
}).listen(Number(process.argv[2]), '127.0.0.1');
