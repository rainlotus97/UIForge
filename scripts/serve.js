const http = require('http');
const fs = require('fs');
const path = require('path');
const { recognizeGlyphCrops } = require('../packages/ir2-core/local-ocr');
const mcpStore = require('../packages/mcp-server/store');

const ROOT = path.resolve(__dirname, '..');
const PORT = parseInt(process.env.PORT || '4173', 10);
const LIVE_RELOAD_ROUTE = '/__dev/events';
const WATCHED_EXTENSIONS = new Set(['.html', '.js', '.css', '.svg', '.json', '.png', '.jpg', '.jpeg', '.webp', '.ets']);
const IGNORED_WATCH_DIRECTORIES = new Set(['.git', 'node_modules', 'reports']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ets': 'text/plain; charset=utf-8'
};

function readJsonBody(req, limitBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function shouldReloadForPath(filename) {
  if (!filename) return false;

  const relativePath = String(filename).replace(/\\/g, '/');
  const segments = relativePath.split('/');
  if (segments.some((segment) => IGNORED_WATCH_DIRECTORIES.has(segment))) return false;

  // Node's --watch restarts the dev server for these server-side modules.
  if (relativePath === 'scripts/serve.js' || relativePath === 'packages/ir2-core/local-ocr.js') return false;

  return WATCHED_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

function injectLiveReloadScript(html) {
  const script = `
<script>
(() => {
  const source = new EventSource('${LIVE_RELOAD_ROUTE}');
  let connectedOnce = false;

  source.addEventListener('open', () => {
    if (connectedOnce) window.location.reload();
    connectedOnce = true;
  });
  source.addEventListener('reload', () => window.location.reload());
})();
</script>
`;

  if (/<\/body\s*>/i.test(html)) return html.replace(/<\/body\s*>/i, `${script}</body>`);
  return `${html}${script}`;
}

function startServer(port = PORT) {
  const liveReloadClients = new Set();
  let watcher = null;
  let reloadTimer = null;

  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url || '/').split('?')[0];

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (reqPath === LIVE_RELOAD_ROUTE && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write('retry: 500\n: connected\n\n');
      liveReloadClients.add(res);
      res.on('close', () => liveReloadClients.delete(res));
      return;
    }

    if (reqPath === '/api/ocr' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await recognizeGlyphCrops(body.items || [], { langTag: body.langTag });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ texts: {}, error: err.message }));
      }
      return;
    }

    if (reqPath === '/api/mcp/bundles') {
      try {
        if (req.method === 'GET') {
          const status = url.searchParams.get('status') || 'all';
          const bundles = mcpStore.listBundles({ status });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ bundles }));
          return;
        }
        if (req.method === 'POST') {
          const body = await readJsonBody(req, 48 * 1024 * 1024);
          const bundle = mcpStore.saveBundle(body);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, bundle }));
          return;
        }
        if (req.method === 'DELETE') {
          const id = url.searchParams.get('id');
          const deleted = id ? mcpStore.deleteBundle(id) : false;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: deleted }));
          return;
        }
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
        return;
      }
    }

    const rel = reqPath === '/' ? '/index.html' : reqPath;
    const safePath = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(ROOT, safePath);

    if (!fullPath.startsWith(ROOT)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.readFile(fullPath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      const body = ext === '.html' ? injectLiveReloadScript(data.toString('utf8')) : data;
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(body);
    });
  });

  server.on('close', () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    if (watcher) watcher.close();
    for (const client of liveReloadClients) client.end();
    liveReloadClients.clear();
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      try {
        watcher = fs.watch(ROOT, { recursive: true }, (_eventType, filename) => {
          if (!shouldReloadForPath(filename)) return;

          if (reloadTimer) clearTimeout(reloadTimer);
          reloadTimer = setTimeout(() => {
            for (const client of liveReloadClients) {
              if (!client.destroyed) client.write('event: reload\ndata: source changed\n\n');
            }
          }, 120);
        });
        watcher.on('error', (err) => {
          console.warn(`Live reload file watcher stopped: ${err.message}`);
        });
      } catch (err) {
        console.warn(`Live reload unavailable: ${err.message}`);
      }

      resolve(server);
    });
  });
}

if (require.main === module) {
  startServer(PORT).then(() => {
    console.log(`IR2 Workbench running at http://127.0.0.1:${PORT} (live reload enabled)`);
  });
}

module.exports = { startServer };
