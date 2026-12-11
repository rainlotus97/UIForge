const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const store = require('./store');
const { validateIR2 } = require('../ir2-core/validator');

const VERSION = 'delivery/v1';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function snapshotDir() {
  return path.join(store.getStoreDir(), 'component-snapshots');
}

function save(type, bytes) {
  const sha256 = digest(bytes);
  const directory = snapshotDir();
  fs.mkdirSync(directory, { recursive: true });
  const filename = path.join(directory, sha256);
  if (!fs.existsSync(filename)) {
    const temp = path.join(directory, randomUUID());
    fs.writeFileSync(temp, bytes, { flag: 'wx' });
    try { fs.renameSync(temp, filename); } finally { fs.rmSync(temp, { force: true }); }
  }
  return { version: VERSION, type, sha256 };
}

function exportComponent({ bundleId, itemId }) {
  const payload = store.readItemPayload(bundleId, itemId);
  if (!payload) throw new Error('Unknown bundle/item ID');
  const { item, irDoc } = payload;
  if (!item.svgPath || !item.irPath || !item.blueprintPath || !irDoc) {
    throw new Error('A stored SVG, complete IR and compact IR are required');
  }
  const file = (filename, type) => filename && fs.existsSync(filename) ? save(type, fs.readFileSync(filename)) : null;
  const assets = item.assetsDir && fs.existsSync(item.assetsDir)
    ? fs.readdirSync(item.assetsDir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort()
      .map(name => ({ name, ref: file(path.join(item.assetsDir, name), 'image/svg+xml') }))
    : [];
  const validation = validateIR2(irDoc);
  const schemaReport = save('ui-forge/schema-report', Buffer.from(JSON.stringify(validation)));
  const manifest = {
    version: VERSION, bundleId, itemId, name: item.name, notes: item.notes || '',
    viewport: item.viewport, componentContract: irDoc.componentContract || { props: [], callbacks: [] },
    files: {
      svg: file(item.svgPath, 'image/svg+xml'), ir: file(item.irPath, 'ir2/document'),
      blueprint: file(item.blueprintPath, 'ir2/blueprint'), baseline: file(item.imagePath, 'image/png'),
      handoff: file(item.handoffPath, 'text/markdown'),
      code: Object.fromEntries(Object.keys(item.codeFiles || {}).sort().map(lang => [lang, file(item.codeFiles[lang], `code/${lang}`)])),
      assets
    },
    checks: [
      { check: 'component-source', status: 'PASS' },
      { check: 'component-schema', status: validation.valid ? 'PASS' : 'FAIL', report: schemaReport },
      { check: 'component-runtime', status: 'NOT_RUN' }
    ]
  };
  const ref = save('ui-forge/component', Buffer.from(JSON.stringify(manifest)));
  return { ref, manifest };
}

function readComponentArtifact({ sha256, offset = 0, length = 49152 }) {
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('Invalid artifact hash');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 49152) {
    throw new Error('Invalid artifact range');
  }
  const filename = path.join(snapshotDir(), sha256);
  const bytes = fs.readFileSync(filename);
  if (digest(bytes) !== sha256 || offset > bytes.length) throw new Error('Invalid artifact content or offset');
  const end = Math.min(bytes.length, offset + length);
  return { sha256, offset, size: bytes.length, nextOffset: end < bytes.length ? end : null, base64: bytes.subarray(offset, end).toString('base64') };
}

module.exports = { exportComponent, readComponentArtifact };
