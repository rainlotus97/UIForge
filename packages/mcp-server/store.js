const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function getStoreDir() {
  return process.env.UI_FORGE_STORE_DIR || process.env.IR2_MCP_STORE_DIR || path.join(os.homedir(), '.ui-forge', 'store');
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getIndexPath() {
  const dir = getStoreDir();
  ensureDir(dir);
  return path.join(dir, 'index.json');
}

function readIndex() {
  const idxPath = getIndexPath();
  if (!fs.existsSync(idxPath)) {
    return { bundles: [] };
  }
  try {
    const raw = fs.readFileSync(idxPath, 'utf8');
    const parsed = JSON.parse(raw);
    return { bundles: Array.isArray(parsed?.bundles) ? parsed.bundles : [] };
  } catch (_) {
    return { bundles: [] };
  }
}

function writeIndex(data) {
  const idxPath = getIndexPath();
  ensureDir(path.dirname(idxPath));
  fs.writeFileSync(idxPath, JSON.stringify(data, null, 2), 'utf8');
}

function makeShortId(prefix = 'R') {
  return `${prefix}-${crypto.randomBytes(3).toString('hex')}`;
}

function safeFileName(name, fallback = 'item') {
  const cleaned = String(name || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return cleaned || fallback;
}

function writeBase64Png(filePath, dataUrlOrBase64) {
  if (!dataUrlOrBase64 || typeof dataUrlOrBase64 !== 'string') return false;
  const b64 = dataUrlOrBase64.replace(/^data:image\/\w+;base64,/, '');
  if (!b64) return false;
  fs.writeFileSync(filePath, Buffer.from(b64, 'base64'));
  return true;
}

const LANG_FILE_MAP = {
  html: { key: 'html', file: 'index.html' },
  arkui: { key: 'arkui', file: 'Component.ets' },
  swiftui: { key: 'swiftui', file: 'Component.swift' },
  compose: { key: 'compose', file: 'Component.kt' }
};

function saveBundle(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid bundle payload');
  }
  const storeDir = getStoreDir();
  const index = readIndex();
  const now = new Date().toISOString();

  const bundleId = payload.id || `req_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
  const existingIdx = index.bundles.findIndex(b => b.id === bundleId);
  const shortId = existingIdx >= 0 ? index.bundles[existingIdx].shortId : makeShortId('R');

  const bundleDir = path.join(storeDir, 'bundles', bundleId);
  ensureDir(bundleDir);

  const rawItems = Array.isArray(payload.items) ? payload.items : [];
  const savedItems = [];

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== 'object') continue;
    const itemId = item.id || `ui_${i + 1}_${crypto.randomBytes(2).toString('hex')}`;
    const itemDir = path.join(bundleDir, 'items', safeFileName(itemId, `ui_${i + 1}`));
    ensureDir(itemDir);

    let imagePath = null;
    if (item.pngDataUrl) {
      const p = path.join(itemDir, 'ground-truth.png');
      if (writeBase64Png(p, item.pngDataUrl)) imagePath = p;
    }

    let irPath = null;
    if (item.irJson) {
      irPath = path.join(itemDir, 'design-ir2.json');
      const jsonStr = typeof item.irJson === 'string' ? item.irJson : JSON.stringify(item.irJson, null, 2);
      fs.writeFileSync(irPath, jsonStr, 'utf8');
    }

    let svgPath = null;
    if (typeof item.rawSvg === 'string' && item.rawSvg.trim()) {
      svgPath = path.join(itemDir, 'source.svg');
      fs.writeFileSync(svgPath, item.rawSvg, 'utf8');
    }

    let blueprintPath = null;
    if (item.blueprintJson) {
      blueprintPath = path.join(itemDir, 'blueprint-ir2-lite.json');
      const bpStr = typeof item.blueprintJson === 'string' ? item.blueprintJson : JSON.stringify(item.blueprintJson, null, 2);
      fs.writeFileSync(blueprintPath, bpStr, 'utf8');
    }

    let handoffPath = null;
    if (item.handoffMd) {
      handoffPath = path.join(itemDir, 'AGENT_HANDOFF.md');
      fs.writeFileSync(handoffPath, String(item.handoffMd), 'utf8');
    }

    const codeFiles = {};
    const targetLang = item.targetLang || payload.targetLang || 'html';
    if (item.code && typeof item.code === 'object') {
      const codeDir = path.join(itemDir, 'code');
      ensureDir(codeDir);
      for (const [langKey, codeContent] of Object.entries(item.code)) {
        if (typeof codeContent !== 'string' || !codeContent) continue;
        const meta = LANG_FILE_MAP[langKey];
        const fname = meta ? meta.file : `${safeFileName(langKey)}.txt`;
        const cp = path.join(codeDir, fname);
        fs.writeFileSync(cp, codeContent, 'utf8');
        codeFiles[langKey] = cp;
      }
    }

    let assetsDir = null;
    if (Array.isArray(item.svgAssets) && item.svgAssets.length > 0) {
      assetsDir = path.join(itemDir, 'assets');
      ensureDir(assetsDir);
      for (const asset of item.svgAssets) {
        if (asset && asset.id && typeof asset.content === 'string') {
          fs.writeFileSync(path.join(assetsDir, `${safeFileName(asset.id)}.svg`), asset.content, 'utf8');
        }
      }
    }

    savedItems.push({
      id: itemId,
      name: String(item.name || `UI组件_${i + 1}`).trim(),
      notes: String(item.notes || '').trim(),
      targetLang,
      viewport: item.viewport || null,
      imagePath,
      svgPath,
      irPath,
      blueprintPath,
      handoffPath,
      codeFiles,
      assetsDir
    });
  }

  const record = {
    id: bundleId,
    shortId,
    title: String(payload.title || '未命名需求包').trim(),
    reqLink: String(payload.reqLink || '').trim(),
    notes: String(payload.notes || '').trim(),
    targetLang: payload.targetLang || 'html',
    status: payload.status || (existingIdx >= 0 ? index.bundles[existingIdx].status : 'pending'),
    createdAt: existingIdx >= 0 ? index.bundles[existingIdx].createdAt : now,
    updatedAt: now,
    items: savedItems
  };

  if (existingIdx >= 0) {
    index.bundles[existingIdx] = record;
  } else {
    index.bundles.unshift(record);
  }
  writeIndex(index);
  return record;
}

function listBundles({ status = 'all' } = {}) {
  const { bundles } = readIndex();
  if (!status || status === 'all') return bundles;
  return bundles.filter(b => b.status === status);
}

function findBundle(query) {
  const { bundles } = readIndex();
  if (bundles.length === 0) return null;
  if (!query || !String(query).trim()) {
    return bundles.find(b => b.status === 'pending') || bundles[0];
  }
  const q = String(query).trim();
  const numMatch = q.match(/^#?(\d+)$/);
  if (numMatch) {
    const idx = parseInt(numMatch[1], 10) - 1;
    if (idx >= 0 && idx < bundles.length) return bundles[idx];
  }
  const qLower = q.toLowerCase();
  return (
    bundles.find(b => b.id === q || (b.shortId && b.shortId.toLowerCase() === qLower)) ||
    bundles.find(b => (b.title || '').toLowerCase().includes(qLower)) ||
    null
  );
}

function findUiItem(query) {
  const { bundles } = readIndex();
  const q = String(query || '').trim().toLowerCase();
  for (const b of bundles) {
    for (const item of b.items || []) {
      if (!q) return { bundle: b, item };
      if (item.id.toLowerCase() === q || (item.name || '').toLowerCase().includes(q)) {
        return { bundle: b, item };
      }
    }
  }
  return null;
}

function updateBundleStatus(query, status) {
  const index = readIndex();
  const found = findBundle(query);
  if (!found) return null;
  const target = index.bundles.find(b => b.id === found.id);
  if (!target) return null;
  target.status = status;
  target.updatedAt = new Date().toISOString();
  writeIndex(index);
  return target;
}

function saveItemToBundle(bundleId, itemPayload, newBundleMeta = {}) {
  const index = readIndex();
  const existing = bundleId ? index.bundles.find(b => b.id === bundleId) : null;
  if (!existing) {
    return saveBundle({
      title: newBundleMeta.title || itemPayload?.name || '未命名需求',
      reqLink: newBundleMeta.reqLink || '',
      notes: newBundleMeta.notes || '',
      targetLang: newBundleMeta.targetLang || itemPayload?.targetLang || 'html',
      items: itemPayload ? [itemPayload] : []
    });
  }

  // Update or append item while preserving other items in the bundle
  const storeDir = getStoreDir();
  const bundleDir = path.join(storeDir, 'bundles', existing.id);
  ensureDir(bundleDir);

  const itemId = itemPayload.id || `ui_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
  const itemDir = path.join(bundleDir, 'items', safeFileName(itemId, 'ui_item'));
  ensureDir(itemDir);

  let imagePath = null;
  if (itemPayload.pngDataUrl) {
    const p = path.join(itemDir, 'ground-truth.png');
    if (writeBase64Png(p, itemPayload.pngDataUrl)) imagePath = p;
  }
  let svgPath = null;
  if (typeof itemPayload.rawSvg === 'string' && itemPayload.rawSvg.trim()) {
    svgPath = path.join(itemDir, 'source.svg');
    fs.writeFileSync(svgPath, itemPayload.rawSvg, 'utf8');
  }
  let irPath = null;
  if (itemPayload.irJson) {
    irPath = path.join(itemDir, 'design-ir2.json');
    fs.writeFileSync(irPath, typeof itemPayload.irJson === 'string' ? itemPayload.irJson : JSON.stringify(itemPayload.irJson, null, 2), 'utf8');
  }
  let blueprintPath = null;
  if (itemPayload.blueprintJson) {
    blueprintPath = path.join(itemDir, 'blueprint-ir2-lite.json');
    fs.writeFileSync(blueprintPath, typeof itemPayload.blueprintJson === 'string' ? itemPayload.blueprintJson : JSON.stringify(itemPayload.blueprintJson, null, 2), 'utf8');
  }
  let handoffPath = null;
  if (itemPayload.handoffMd) {
    handoffPath = path.join(itemDir, 'AGENT_HANDOFF.md');
    fs.writeFileSync(handoffPath, String(itemPayload.handoffMd), 'utf8');
  }
  const codeFiles = {};
  const targetLang = itemPayload.targetLang || existing.targetLang || 'html';
  if (itemPayload.code && typeof itemPayload.code === 'object') {
    const codeDir = path.join(itemDir, 'code');
    ensureDir(codeDir);
    for (const [langKey, codeContent] of Object.entries(itemPayload.code)) {
      if (typeof codeContent !== 'string' || !codeContent) continue;
      const meta = LANG_FILE_MAP[langKey];
      const cp = path.join(codeDir, meta ? meta.file : `${safeFileName(langKey)}.txt`);
      fs.writeFileSync(cp, codeContent, 'utf8');
      codeFiles[langKey] = cp;
    }
  }
  let assetsDir = null;
  if (Array.isArray(itemPayload.svgAssets) && itemPayload.svgAssets.length > 0) {
    assetsDir = path.join(itemDir, 'assets');
    ensureDir(assetsDir);
    for (const asset of itemPayload.svgAssets) {
      if (asset && asset.id && typeof asset.content === 'string') {
        fs.writeFileSync(path.join(assetsDir, `${safeFileName(asset.id)}.svg`), asset.content, 'utf8');
      }
    }
  }

  const savedItem = {
    id: itemId,
    name: String(itemPayload.name || '未命名组件').trim(),
    notes: String(itemPayload.notes || '').trim(),
    targetLang,
    viewport: itemPayload.viewport || null,
    imagePath,
    svgPath,
    irPath,
    blueprintPath,
    handoffPath,
    codeFiles,
    assetsDir
  };

  const prevIdx = existing.items.findIndex(it => it.id === itemId);
  if (prevIdx >= 0) {
    existing.items[prevIdx] = savedItem;
  } else {
    existing.items.push(savedItem);
  }
  existing.updatedAt = new Date().toISOString();
  writeIndex(index);
  return existing;
}

function updateBundleMeta(bundleId, updates = {}) {
  const index = readIndex();
  const target = index.bundles.find(b => b.id === bundleId);
  if (!target) return null;
  if (typeof updates.title === 'string') target.title = updates.title.trim() || target.title;
  if (typeof updates.reqLink === 'string') target.reqLink = updates.reqLink.trim();
  if (typeof updates.notes === 'string') target.notes = updates.notes.trim();
  if (typeof updates.targetLang === 'string') target.targetLang = updates.targetLang;
  if (typeof updates.status === 'string') target.status = updates.status;
  target.updatedAt = new Date().toISOString();
  writeIndex(index);
  return target;
}

function removeItemFromBundle(bundleId, itemId) {
  const index = readIndex();
  const target = index.bundles.find(b => b.id === bundleId);
  if (!target) return null;
  target.items = (target.items || []).filter(it => it.id !== itemId);
  target.updatedAt = new Date().toISOString();
  writeIndex(index);
  return target;
}

function readItemPayload(bundleId, itemId) {
  const index = readIndex();
  const bundle = index.bundles.find(b => b.id === bundleId);
  if (!bundle) return null;
  const item = (bundle.items || []).find(it => it.id === itemId);
  if (!item) return null;
  let rawSvg = '';
  if (item.svgPath && fs.existsSync(item.svgPath)) {
    rawSvg = fs.readFileSync(item.svgPath, 'utf8');
  }
  let irDoc = null;
  if (item.irPath && fs.existsSync(item.irPath)) {
    try {
      irDoc = JSON.parse(fs.readFileSync(item.irPath, 'utf8'));
    } catch (_) { }
  }
  return { bundle, item, rawSvg, irDoc };
}

function deleteBundle(bundleId) {
  const index = readIndex();
  const next = index.bundles.filter(b => b.id !== bundleId);
  if (next.length === index.bundles.length) return false;
  index.bundles = next;
  writeIndex(index);
  return true;
}

module.exports = {
  getStoreDir,
  saveBundle,
  saveItemToBundle,
  updateBundleMeta,
  removeItemFromBundle,
  readItemPayload,
  listBundles,
  findBundle,
  findUiItem,
  updateBundleStatus,
  deleteBundle
};
