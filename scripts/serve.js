const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { recognizeGlyphCrops } = require('../packages/ir2-core/local-ocr');
const mcpStore = require('../packages/mcp-server/store');
const { processJsonRpcRequest } = require('../packages/mcp-server/index');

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
  const sseSessions = new Map();
  let watcher = null;
  let reloadTimer = null;

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const reqPath = parsedUrl.pathname;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Mcp-Session-Id, Accept');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (reqPath === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'ok',
        service: 'ui-forge',
        sseUrl: `http://127.0.0.1:${port}/sse`,
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        activeSseSessions: sseSessions.size
      }));
      return;
    }

    if (reqPath === '/sse' && req.method === 'GET') {
      const sessionId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(12).toString('hex');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(`event: endpoint\ndata: /message?sessionId=${sessionId}\n\n`);
      const heartbeat = setInterval(() => {
        if (!res.destroyed) res.write(': ping\n\n');
      }, 15000);
      sseSessions.set(sessionId, { res, heartbeat });
      req.on('close', () => {
        clearInterval(heartbeat);
        sseSessions.delete(sessionId);
      });
      return;
    }

    if (reqPath === '/message' && req.method === 'POST') {
      const sessionId = parsedUrl.searchParams.get('sessionId');
      const session = sessionId ? sseSessions.get(sessionId) : Array.from(sseSessions.values())[0];
      if (!session || session.res.destroyed) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'No active SSE session found' }));
        return;
      }
      try {
        const rpcReq = await readJsonBody(req);
        const rpcResp = processJsonRpcRequest(rpcReq);
        if (rpcResp) {
          session.res.write(`event: message\ndata: ${JSON.stringify(rpcResp)}\n\n`);
        }
        res.writeHead(202, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Accepted');
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (reqPath === '/mcp') {
      if (req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Method Not Allowed: use POST /mcp for Streamable HTTP or GET /sse for legacy SSE' }));
        return;
      }
      if (req.method === 'POST') {
        try {
          const rpcReq = await readJsonBody(req);
          const sessionId = req.headers['mcp-session-id'] || (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(12).toString('hex'));
          if (Array.isArray(rpcReq)) {
            const results = rpcReq.map(processJsonRpcRequest).filter(Boolean);
            if (results.length === 0) {
              res.writeHead(202, { 'Mcp-Session-Id': String(sessionId) });
              res.end();
              return;
            }
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Mcp-Session-Id': String(sessionId)
            });
            res.end(JSON.stringify(results));
            return;
          }
          const rpcResp = processJsonRpcRequest(rpcReq);
          if (!rpcResp) {
            res.writeHead(202, { 'Mcp-Session-Id': String(sessionId) });
            res.end();
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Mcp-Session-Id': String(sessionId)
          });
          res.end(JSON.stringify(rpcResp));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } }));
        }
        return;
      }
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
          const status = parsedUrl.searchParams.get('status') || 'all';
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
          const id = parsedUrl.searchParams.get('id');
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

    if (reqPath === '/api/mcp/bundles/item') {
      try {
        if (req.method === 'POST') {
          const body = await readJsonBody(req, 48 * 1024 * 1024);
          const bundle = mcpStore.saveItemToBundle(body.bundleId, body.item, body.newBundleMeta || {});
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, bundle }));
          return;
        }
        if (req.method === 'DELETE') {
          const bundleId = parsedUrl.searchParams.get('bundleId');
          const itemId = parsedUrl.searchParams.get('itemId');
          const bundle = bundleId && itemId ? mcpStore.removeItemFromBundle(bundleId, itemId) : null;
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: Boolean(bundle), bundle }));
          return;
        }
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
        return;
      }
    }

    if (reqPath === '/api/mcp/bundles/meta' && (req.method === 'POST' || req.method === 'PATCH')) {
      try {
        const body = await readJsonBody(req);
        const bundle = mcpStore.updateBundleMeta(body.bundleId, body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: Boolean(bundle), bundle }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (reqPath === '/api/mcp/bundles/item-load' && req.method === 'GET') {
      const bundleId = parsedUrl.searchParams.get('bundleId');
      const itemId = parsedUrl.searchParams.get('itemId');
      const loaded = bundleId && itemId ? mcpStore.readItemPayload(bundleId, itemId) : null;
      if (!loaded) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Item not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, ...loaded }));
      return;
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
    for (const sess of sseSessions.values()) {
      clearInterval(sess.heartbeat);
      try { sess.res.end(); } catch (_) { }
    }
    sseSessions.clear();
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
