const fs = require('node:fs');
const path = require('node:path');
const { send } = require('./mcp.cjs');

const assets = {
  '/': ['panel.html', 'text/html'],
  '/panel.css': ['panel.css', 'text/css'],
  '/panel.js': ['panel.js', 'text/javascript']
};

function panel(config) {
  return async (req, res, url) => {
    if (req.method !== 'GET') return false;
    if (url.pathname === '/project') {
      send(res, 200, { name: config.project, platform: config.platform, profile: config.profile || 'delivery',
        agents: Object.keys(config.agents || {}), target: config.target, checks: config.requiredChecks || [] });
      return true;
    }
    if (!Object.hasOwn(assets, url.pathname)) return false;
    const [file, type] = assets[url.pathname];
    res.writeHead(200, {
      'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'"
    });
    res.end(fs.readFileSync(path.join(__dirname, 'panel', file)));
    return true;
  };
}

module.exports = { panel };
