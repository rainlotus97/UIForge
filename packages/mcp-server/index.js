#!/usr/bin/env node
const fs = require('fs');
const store = require('./store');

const SERVER_INFO = {
  name: 'ui-forge',
  version: '1.0.0'
};

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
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

function formatItemSection(item, idx, langFilter) {
  const lines = [];
  lines.push(`### 组件 ${idx + 1}: ${item.name} (\`${item.id}\`)`);
  if (item.notes) lines.push(`- **组件备注 / 交互说明**: ${item.notes}`);
  if (item.viewport) lines.push(`- **基准尺寸**: ${item.viewport.width} x ${item.viewport.height}`);
  if (item.imagePath) lines.push(`- **视觉真值图 (PNG)**: \`${item.imagePath}\``);
  if (item.assetsDir) lines.push(`- **SVG 图标资产目录**: \`${item.assetsDir}\``);
  if (item.irPath) lines.push(`- **完整 IR2 JSON**: \`${item.irPath}\``);

  const bp = safeReadText(item.blueprintPath, 24000);
  if (bp) {
    lines.push('\n#### IR2 轻量结构蓝图 (`blueprint-ir2-lite.json`)');
    lines.push('```json\n' + bp + '\n```');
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

    const itemSections = (bundle.items || []).map((it, idx) => formatItemSection(it, idx, langFilter)).join('\n\n---\n\n');
    const footer = [
      '',
      '---',
      '## 🤖 Agent 自动拆解与实现指引',
      '1. 结合上方「外部需求链接/说明」与每个组件的「名称、备注、IR2 蓝图」理解业务关系与交互边界；',
      '2. 将多个 UI 组件按职责拆分为独立模块/组件文件，复用设计 Token 与布局约束；',
      '3. 如需核对视觉细节，可直接读取各组件的 `视觉真值图 (PNG)`；',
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
        capabilities: { tools: {} },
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
