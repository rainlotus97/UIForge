#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { exportComponent, readComponentArtifact } = require('./component-snapshot');

const APP_RESOURCE_URI = 'ui://ui-forge/workbench.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

function loadAppHtml() {
  const htmlPath = process.env.UI_FORGE_APP_HTML || path.join(__dirname, 'dist', 'ui-forge-app.html');
  if (fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, 'utf8');
  }
  return '<!doctype html><html><body><p>UI Forge App bundle missing. Run npm run build:app.</p></body></html>';
}

function summarizeBundlesForApp(bundles) {
  return (bundles || []).map(b => ({
    id: b.id,
    shortId: b.shortId,
    title: b.title,
    reqLink: b.reqLink || '',
    notes: b.notes || '',
    targetLang: b.targetLang || 'html',
    status: b.status || 'pending',
    items: (b.items || []).map(it => ({
      id: it.id,
      name: it.name,
      notes: it.notes || '',
      targetLang: it.targetLang || b.targetLang || 'html',
      viewport: it.viewport || null
    }))
  }));
}

const SERVER_INFO = {
  name: 'ui-forge',
  version: '1.0.0'
};

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'export_component_snapshot',
    description: 'Freeze the currently selected saved component and return an immutable manifest with separate artifact references.',
    inputSchema: { type: 'object', properties: { bundleId: { type: 'string' }, itemId: { type: 'string' } }, required: ['bundleId', 'itemId'] }
  },
  {
    name: 'read_component_artifact',
    description: 'Read a chunk of an exported component artifact by SHA-256.',
    inputSchema: { type: 'object', properties: { sha256: { type: 'string' }, offset: { type: 'integer' }, length: { type: 'integer' } }, required: ['sha256'] }
  },
  {
    name: 'open_ui_forge',
    title: 'UI Forge',
    description: 'Open the interactive UI Forge requirement tree & component previewer inside Antigravity (inline, side pane, or full-page). All arguments are optional.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional requirement ID, shortId, or title keyword to preselect.'
        }
      }
    },
    _meta: {
      ui: { resourceUri: APP_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'UI Forge' },
          { type: 'global', title: 'UI Forge' }
        ]
      }
    }
  },
  {
    name: 'app_list_bundles',
    description: 'App-only tool: list summarized requirement bundles for UI Forge App.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'app_get_item_detail',
    description: 'App-only tool: retrieve component preview image, blueprint, and generated code for UI Forge App.',
    inputSchema: {
      type: 'object',
      properties: {
        bundleId: { type: 'string' },
        itemId: { type: 'string' }
      },
      required: ['bundleId', 'itemId']
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'app_update_bundle_meta',
    description: 'App-only tool: persist requirement metadata edits from UI Forge App.',
    inputSchema: {
      type: 'object',
      properties: {
        bundleId: { type: 'string' },
        title: { type: 'string' },
        reqLink: { type: 'string' },
        notes: { type: 'string' },
        targetLang: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }
      },
      required: ['bundleId']
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'app_delete_bundle',
    description: 'App-only tool: delete a requirement bundle from UI Forge App.',
    inputSchema: {
      type: 'object',
      properties: { bundleId: { type: 'string' } },
      required: ['bundleId']
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'app_remove_item',
    description: 'App-only tool: remove a UI item from a requirement bundle.',
    inputSchema: {
      type: 'object',
      properties: {
        bundleId: { type: 'string' },
        itemId: { type: 'string' }
      },
      required: ['bundleId', 'itemId']
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'list_requirements',
    description: 'List all UI requirement bundles pushed from IR2 Workbench. Shows index (#1, #2), shortId, title, external requirement link, target language, status, and all included SVG/UI items with their names and notes.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['all', 'pending', 'in_progress', 'completed'],
          description: 'Filter bundles by status. Defaults to "all".'
        }
      }
    }
  },
  {
    name: 'get_requirement_bundle',
    description: 'Retrieve a complete UI requirement bundle by index (#1), shortId, ID, or title keyword (defaults to latest pending bundle). Returns the requirement metadata, external requirement link (for cross-referencing another Requirement MCP), and full IR2 blueprints + generated code + ground-truth image paths for every UI component in the bundle so the agent can decompose and implement them automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Bundle index (#1), shortId (e.g. R-a1b2c3), ID, or title keyword. Omit for latest.'
        },
        target_lang: {
          type: 'string',
          enum: ['html', 'arkui', 'swiftui', 'compose', 'all'],
          description: 'Optional target language filter for returned code. Defaults to the bundle targetLang.'
        },
        mark_in_progress: {
          type: 'boolean',
          description: 'Whether to mark this bundle as in_progress upon retrieval. Defaults to false.'
        },
        detail_level: {
          type: 'string',
          enum: ['full', 'blueprint_only', 'summary'],
          description: 'Token optimization level: "full" (default, minified blueprint + code), "blueprint_only" (no code), or "summary" (semantic intent + paths only; fetch individual code via get_ui_item).'
        }
      }
    }
  },
  {
    name: 'get_ui_item',
    description: 'Retrieve a single processed UI component from any requirement bundle by item ID or name, including its IR2 blueprint, target code, SVG assets directory, and ground-truth PNG path.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'UI item ID or name keyword.'
        },
        target_lang: {
          type: 'string',
          enum: ['html', 'arkui', 'swiftui', 'compose', 'all'],
          description: 'Optional target language filter for returned code.'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'update_requirement_status',
    description: 'Update the implementation status of a requirement bundle (pending, in_progress, or completed).',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Bundle index (#1), shortId, ID, or title keyword.'
        },
        status: {
          type: 'string',
          enum: ['pending', 'in_progress', 'completed'],
          description: 'New status for the requirement bundle.'
        }
      },
      required: ['query', 'status']
    }
  }
];

function safeReadText(filePath, maxChars = 60000) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    if (content.length > maxChars) {
      return content.slice(0, maxChars) + `\n... [truncated, full file at: ${filePath}]`;
    }
    return content;
  } catch (_) {
    return null;
  }
}

function extractSemanticIntent(bpObj) {
  const texts = [];
  const caveats = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Text' && node.text?.content) {
      const fs = node.text.style?.fontSize;
      const fw = node.text.style?.fontWeight;
      texts.push(`${node.text.content}${fs ? ` (${fs}px/${fw || 400})` : ''}`);
      if (String(node.text.content).includes('[待回填文本')) {
        caveats.add('包含未识别的转曲文本/图标占位符，可核对视觉图或 SVG 资产');
      }
    }
    const shadows = node.style?.shadows;
    if (Array.isArray(shadows) && shadows.some(s => s.type === 'inner')) {
      caveats.add('含 inner 内阴影/内发光（ArkUI .shadow() 仅支持外投影，请用 Stack + .clip(true) + 边缘渐变模拟）');
    }
    if (Array.isArray(node.children)) node.children.forEach(walk);
  };
  walk(bpObj?.tree || bpObj?.root || bpObj);
  return { texts, caveats: Array.from(caveats) };
}

function formatItemSection(item, idx, langFilter, detailLevel = 'full') {
  const lines = [];
  lines.push(`### 组件 ${idx + 1}: ${item.name} (\`${item.id}\`)`);
  if (item.notes) lines.push(`- **组件备注 / 交互说明**: ${item.notes}`);
  if (item.viewport) lines.push(`- **基准尺寸**: ${item.viewport.width} x ${item.viewport.height}`);
  if (item.imagePath) lines.push(`- **视觉真值图 (PNG)**: \`${item.imagePath}\``);
  if (item.assetsDir) lines.push(`- **SVG 图标资产目录**: \`${item.assetsDir}\``);
  if (item.irPath) lines.push(`- **完整 IR2 JSON**: \`${item.irPath}\``);

  const bpRaw = safeReadText(item.blueprintPath, 30000);
  let bpMinified = bpRaw;
  if (bpRaw) {
    try {
      const bpObj = JSON.parse(bpRaw);
      bpMinified = JSON.stringify(bpObj);
      const intent = extractSemanticIntent(bpObj);
      if (intent.texts.length > 0) {
        lines.push(`- **文案清单**: ${intent.texts.join(' ｜ ')}`);
      }
      if (intent.caveats.length > 0) {
        lines.push(`- **实现注意**: ${intent.caveats.join('；')}`);
      }
    } catch (_) { }
  }

  if (detailLevel === 'summary') {
    lines.push(`- **按需拉取**: 需要完整蓝图或代码时调用 \`get_ui_item(query="${item.name}")\``);
    return lines.join('\n');
  }

  if (bpMinified) {
    lines.push('\n#### IR2 轻量结构蓝图 (`blueprint-ir2-lite.json`)');
    lines.push('```json\n' + bpMinified + '\n```');
  }

  if (detailLevel === 'blueprint_only') {
    return lines.join('\n');
  }

  const effectiveLang = langFilter && langFilter !== 'all' ? langFilter : item.targetLang;
  const codeEntries = Object.entries(item.codeFiles || {});
  const selectedCodes = effectiveLang && effectiveLang !== 'all'
    ? codeEntries.filter(([k]) => k === effectiveLang)
    : codeEntries;

  for (const [lang, cp] of selectedCodes) {
    const code = safeReadText(cp, 30000);
    if (code) {
      const fence = lang === 'html' ? 'html' : lang === 'arkui' ? 'typescript' : lang === 'swiftui' ? 'swift' : 'kotlin';
      lines.push(`\n#### 目标代码 (${lang}) — \`${cp}\``);
      lines.push('```' + fence + '\n' + code + '\n```');
    }
  }
  return lines.join('\n');
}

function handleToolCall(name, args = {}) {
  if (name === 'export_component_snapshot' || name === 'read_component_artifact') {
    try {
      const data = name === 'export_component_snapshot' ? exportComponent(args) : readComponentArtifact(args);
      return {
        content: [{ type: 'text', text: JSON.stringify(data) }],
        structuredContent: data
      };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  }
  if (name === 'open_ui_forge') {
    const bundles = summarizeBundlesForApp(store.listBundles({ status: 'all' }));
    const found = args.query ? store.findBundle(args.query) : null;
    const selectedId = found ? found.id : (bundles[0]?.id || null);
    const summaryText = bundles.length === 0
      ? 'UI Forge 需求池当前为空。请在 Web 加工台 (http://127.0.0.1:4173) 保存 SVG 组件。'
      : `UI Forge 共有 ${bundles.length} 个需求包：\n` + bundles.map((b, i) => `${i + 1}. [${b.shortId}] ${b.title} (${b.status}, ${b.items.length}个组件)`).join('\n');
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: { bundles, selectedId }
    };
  }

  if (name === 'app_list_bundles') {
    const bundles = summarizeBundlesForApp(store.listBundles({ status: 'all' }));
    return {
      content: [{ type: 'text', text: `Loaded ${bundles.length} bundles` }],
      structuredContent: { bundles }
    };
  }

  if (name === 'app_get_item_detail') {
    const loaded = store.readItemPayload(args.bundleId, args.itemId);
    if (!loaded) {
      return { isError: true, content: [{ type: 'text', text: 'Item not found' }] };
    }
    const { item } = loaded;
    let imageDataUrl = null;
    if (item.imagePath && fs.existsSync(item.imagePath)) {
      try {
        imageDataUrl = 'data:image/png;base64,' + fs.readFileSync(item.imagePath).toString('base64');
      } catch (_) { }
    }
    const blueprint = safeReadText(item.blueprintPath, 40000);
    const codeFiles = {};
    for (const [lang, cp] of Object.entries(item.codeFiles || {})) {
      const code = safeReadText(cp, 40000);
      if (code) codeFiles[lang] = code;
    }
    return {
      content: [{ type: 'text', text: `Loaded ${item.name}` }],
      structuredContent: {
        item: {
          id: item.id,
          name: item.name,
          notes: item.notes || '',
          targetLang: item.targetLang || 'html',
          viewport: item.viewport || null
        },
        imageDataUrl,
        blueprint,
        codeFiles
      }
    };
  }

  if (name === 'app_update_bundle_meta') {
    const updated = store.updateBundleMeta(args.bundleId, args);
    if (!updated) {
      return { isError: true, content: [{ type: 'text', text: 'Bundle not found' }] };
    }
    return {
      content: [{ type: 'text', text: `Updated ${updated.shortId}` }],
      structuredContent: { bundle: summarizeBundlesForApp([updated])[0] }
    };
  }

  if (name === 'app_delete_bundle') {
    const ok = store.deleteBundle(args.bundleId);
    return {
      content: [{ type: 'text', text: ok ? 'Deleted' : 'Not found' }],
      structuredContent: { ok }
    };
  }

  if (name === 'app_remove_item') {
    const updated = store.removeItemFromBundle(args.bundleId, args.itemId);
    return {
      content: [{ type: 'text', text: updated ? 'Removed' : 'Not found' }],
      structuredContent: { bundle: updated ? summarizeBundlesForApp([updated])[0] : null }
    };
  }

  if (name === 'list_requirements') {
    const bundles = store.listBundles({ status: args.status || 'all' });
    if (bundles.length === 0) {
      return {
        content: [{
          type: 'text',
          text: '📭 当前 IR2 工作台需求池为空。\n\n请在 IR2 工作台中加工 SVG 并点击「推送到 MCP 需求池」。'
        }]
      };
    }
    const rows = bundles.map((b, i) => {
      const statusIcon = b.status === 'completed' ? '✅ 已完成' : b.status === 'in_progress' ? '🚧 进行中' : '⏳ 待实现';
      const itemList = (b.items || []).map((it, j) => `   ${j + 1}. **${it.name}**${it.notes ? ` — ${it.notes}` : ''}`).join('\n');
      return [
        `* **#${i + 1} [\`${b.shortId}\`] ${b.title}** (${statusIcon} | 目标端: \`${b.targetLang}\` | ${b.items?.length || 0} 个组件)`,
        b.reqLink ? `  - 关联需求: ${b.reqLink}` : null,
        b.notes ? `  - 需求备注: ${b.notes}` : null,
        itemList || '   (无组件)'
      ].filter(Boolean).join('\n');
    });
    return {
      content: [{
        type: 'text',
        text: `### 📋 IR2 工作台需求池 (共 ${bundles.length} 项)\n\n${rows.join('\n\n')}\n\n---\n💡 可直接说：“实现需求 #1” 或调用 \`get_requirement_bundle\` 自动读取分解并实现。`
      }]
    };
  }

  if (name === 'get_requirement_bundle') {
    let bundle = store.findBundle(args.query);
    if (!bundle) {
      return {
        isError: true,
        content: [{ type: 'text', text: `❌ 未找到匹配的需求包 (${args.query || 'latest'})。请先调用 list_requirements 查看。` }]
      };
    }
    if (args.mark_in_progress) {
      bundle = store.updateBundleStatus(bundle.id, 'in_progress') || bundle;
    }
    const langFilter = args.target_lang || bundle.targetLang || 'html';
    const header = [
      `# 需求包: ${bundle.title} (\`${bundle.shortId}\`)`,
      `- **状态**: \`${bundle.status}\``,
      `- **目标语言**: \`${langFilter}\``,
      bundle.reqLink ? `- **外部需求链接 / ID**: ${bundle.reqLink}\n  > 🤖 **Agent 指引**: 若当前环境已接入需求文档/项目管理 MCP，请先根据此链接或 ID 自动拉取完整需求上下文，再结合下方各个 UI 组件的蓝图与备注进行拆解实现。` : null,
      bundle.notes ? `- **整体需求说明**: ${bundle.notes}` : null,
      `- **包含 UI 组件数**: ${bundle.items?.length || 0}`,
      '',
      '---',
      ''
    ].filter(v => v !== null).join('\n');

    const detailLevel = args.detail_level || 'full';
    const itemSections = (bundle.items || []).map((it, idx) => formatItemSection(it, idx, langFilter, detailLevel)).join('\n\n---\n\n');
    const footer = [
      '',
      '---',
      '## 🤖 Agent 自动拆解与实现指引',
      '1. 结合上方「外部需求链接/说明」与每个组件的「名称、备注、文案清单、IR2 蓝图」理解业务关系与交互边界；',
      '2. 若组件嵌入到现有宿主工程（已有全局 `uiScale` / 缩放体系），请剥离生成代码外层的独立 `designScale` / `@Entry` 壳，直接复用宿主缩放体系；',
      '3. 视觉真值图 (PNG) 仅作可选核对，核心结构与文案/风格约束已包含在语义摘要与蓝图中；',
      `4. 全部实现并验证通过后，可调用 \`update_requirement_status\` 将 \`${bundle.shortId}\` 标记为 \`completed\`。`
    ].join('\n');

    return {
      content: [{ type: 'text', text: header + itemSections + footer }]
    };
  }

  if (name === 'get_ui_item') {
    const found = store.findUiItem(args.query);
    if (!found) {
      return {
        isError: true,
        content: [{ type: 'text', text: `❌ 未找到匹配的 UI 组件 (${args.query || ''})。` }]
      };
    }
    const { bundle, item } = found;
    const text = `所属需求: **${bundle.title}** (\`${bundle.shortId}\`)\n\n` + formatItemSection(item, 0, args.target_lang || item.targetLang);
    return { content: [{ type: 'text', text }] };
  }

  if (name === 'update_requirement_status') {
    const updated = store.updateBundleStatus(args.query, args.status);
    if (!updated) {
      return {
        isError: true,
        content: [{ type: 'text', text: `❌ 未找到需求包 (${args.query})，无法更新状态。` }]
      };
    }
    return {
      content: [{ type: 'text', text: `✅ 已将需求包 **${updated.title}** (\`${updated.shortId}\`) 状态更新为 \`${updated.status}\`。` }]
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `Unknown tool: ${name}` }]
  };
}

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function processJsonRpcRequest(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  // Notifications (no id) require no response
  if (id === undefined || id === null) return null;

  if (method === 'initialize') {
    const clientVersion = params?.protocolVersion;
    const negotiatedVersion = (clientVersion === '2025-03-26' || clientVersion === '2024-11-05')
      ? clientVersion
      : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiatedVersion,
        capabilities: { tools: {}, resources: {} },
        serverInfo: SERVER_INFO,
        instructions: 'Use ui-forge to inspect and implement UI requirement bundles created in the UI Forge workbench. Call list_requirements to see available requirement IDs (e.g. R-xxxxxx), get_requirement_bundle to retrieve all decomposed UI components, blueprints, ground-truth PNGs, and external requirement links (reqLink), and update_requirement_status when implementation finishes.'
      }
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: APP_RESOURCE_URI,
            name: 'UI Forge',
            description: 'Interactive UI Forge requirement tree & component previewer',
            mimeType: APP_MIME_TYPE,
            _meta: { ui: { prefersBorder: false } }
          }
        ]
      }
    };
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri !== APP_RESOURCE_URI) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown resource URI: ${uri}` }
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: APP_MIME_TYPE,
            text: loadAppHtml(),
            _meta: { ui: { prefersBorder: false } }
          }
        ]
      }
    };
  }

  if (method === 'tools/call') {
    try {
      const result = handleToolCall(params?.name, params?.arguments || {});
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Tool execution error: ${err.message}` }]
        }
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  };
}

function handleMessage(msg) {
  const resp = processJsonRpcRequest(msg);
  if (resp) sendJson(resp);
}

if (require.main === module) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    // Support both newline-delimited JSON-RPC and Content-Length framing
    while (buffer.length > 0) {
      if (buffer.startsWith('Content-Length:')) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const header = buffer.slice(0, headerEnd);
        const match = header.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.slice(headerEnd + 4);
          continue;
        }
        const len = parseInt(match[1], 10);
        const bodyStart = headerEnd + 4;
        if (Buffer.byteLength(buffer.slice(bodyStart), 'utf8') < len) break;
        const bodyBuf = Buffer.from(buffer.slice(bodyStart), 'utf8');
        const msgStr = bodyBuf.subarray(0, len).toString('utf8');
        buffer = bodyBuf.subarray(len).toString('utf8');
        try {
          handleMessage(JSON.parse(msgStr));
        } catch (_) { }
      } else {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          handleMessage(JSON.parse(line));
        } catch (_) { }
      }
    }
  });
}

module.exports = { TOOLS, handleToolCall, handleMessage, processJsonRpcRequest };
