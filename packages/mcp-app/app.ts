import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface UiItemSummary {
  id: string;
  name: string;
  notes?: string;
  targetLang?: string;
  viewport?: { width: number; height: number } | null;
}

interface BundleSummary {
  id: string;
  shortId: string;
  title: string;
  reqLink?: string;
  notes?: string;
  targetLang: string;
  status: 'pending' | 'in_progress' | 'completed';
  items: UiItemSummary[];
}

const state = {
  bundles: [] as BundleSummary[],
  selectedBundleId: null as string | null,
  selectedItemId: null as string | null,
  expandedIds: new Set<string>(),
  filterStatus: 'all',
  itemDetail: null as null | {
    item: UiItemSummary;
    imageDataUrl?: string | null;
    blueprint?: string | null;
    codeFiles?: Record<string, string>;
  },
  canMessage: false,
  canContext: false,
  canOpenLinks: false,
  statusMsg: ''
};

const app = new App({ name: 'UI Forge', version: '1.0.0' }, {});

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderStatusPill(status: string): string {
  if (status === 'completed') return '<span class="pill pill-done">已完成</span>';
  if (status === 'in_progress') return '<span class="pill pill-prog">进行中</span>';
  return '<span class="pill pill-pend">待实现</span>';
}

function getSelectedBundle(): BundleSummary | null {
  if (!state.bundles.length) return null;
  return state.bundles.find(b => b.id === state.selectedBundleId) || state.bundles[0];
}

function setFeedback(msg: string) {
  state.statusMsg = msg;
  const el = document.getElementById('statusBar');
  if (el) el.textContent = msg;
}

async function refreshBundles() {
  try {
    const res = await app.callServerTool({ name: 'app_list_bundles', arguments: {} });
    const sc = (res?.structuredContent || {}) as { bundles?: BundleSummary[] };
    if (Array.isArray(sc.bundles)) {
      state.bundles = sc.bundles;
      if (!state.selectedBundleId && state.bundles.length > 0) {
        state.selectedBundleId = state.bundles[0].id;
        state.expandedIds.add(state.bundles[0].id);
      }
      render();
    }
  } catch (err) {
    setFeedback(`刷新失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadItemDetail(bundleId: string, itemId: string) {
  state.selectedBundleId = bundleId;
  state.selectedItemId = itemId;
  state.itemDetail = null;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_get_item_detail',
      arguments: { bundleId, itemId }
    });
    const sc = res?.structuredContent as typeof state.itemDetail;
    if (sc && sc.item) {
      state.itemDetail = sc;
      render();
    }
  } catch (err) {
    setFeedback(`加载组件详情失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  const filtered = state.filterStatus === 'all'
    ? state.bundles
    : state.bundles.filter(b => b.status === state.filterStatus);
  const selected = getSelectedBundle();

  const treeHtml = filtered.length === 0
    ? '<div class="empty">暂无匹配的需求包。可在 Web 加工台 (http://127.0.0.1:4173) 保存 SVG 组件到这里。</div>'
    : filtered.map(b => {
        const expanded = state.expandedIds.has(b.id);
        const isSel = selected?.id === b.id;
        const childrenHtml = (b.items || []).map((it, idx) => {
          const isItemSel = state.selectedItemId === it.id && isSel;
          return `
            <div class="tree-child ${isItemSel ? 'active' : ''}" data-select-item="${esc(b.id)}::${esc(it.id)}">
              <div class="child-main">
                <span class="child-title">${idx + 1}. ${esc(it.name)}</span>
                <span class="muted">${esc(it.targetLang || b.targetLang)}${it.viewport ? ` · ${Math.round(it.viewport.width)}×${Math.round(it.viewport.height)}` : ''}</span>
              </div>
              <button class="btn-mini btn-danger" data-remove-item="${esc(b.id)}::${esc(it.id)}" title="移除组件">✕</button>
            </div>
          `;
        }).join('');

        return `
          <div class="tree-node ${isSel ? 'selected' : ''}">
            <div class="tree-parent" data-toggle-bundle="${esc(b.id)}">
              <div class="parent-left">
                <span class="chev">${expanded ? '▾' : '▸'}</span>
                <code class="short-id">${esc(b.shortId)}</code>
                <span class="parent-title">${esc(b.title)}</span>
              </div>
              <div class="parent-right">
                ${renderStatusPill(b.status)}
                <span class="muted">${b.items?.length || 0}项</span>
              </div>
            </div>
            ${expanded ? `<div class="tree-children">${childrenHtml || '<div class="muted" style="padding:4px 8px;">暂无子组件</div>'}</div>` : ''}
          </div>
        `;
      }).join('');

  let detailHtml = '<div class="empty">点击左侧需求查看详情，或展开点击子组件预览视觉图与代码。</div>';
  if (selected) {
    const item = state.itemDetail && state.selectedItemId ? state.itemDetail : null;
    const codeEntries = item?.codeFiles ? Object.entries(item.codeFiles) : [];

    detailHtml = `
      <div class="detail-head">
        <div>
          <code class="short-id">${esc(selected.shortId)}</code>
          <strong>${esc(selected.title)}</strong>
        </div>
        <div class="detail-actions">
          ${state.canMessage ? `<button class="btn-primary" id="btnSendToAgent">🚀 让 Agent 实现</button>` : ''}
          ${state.canContext ? `<button id="btnAttachCtx">📎 附加到消息</button>` : ''}
        </div>
      </div>

      <div class="form-grid">
        <label>需求名称
          <input id="inpTitle" value="${esc(selected.title)}" />
        </label>
        <label>外部需求链接 / ID
          <input id="inpReqLink" value="${esc(selected.reqLink || '')}" placeholder="可选：外部需求文档或需求 MCP 链接" />
        </label>
        <div class="form-row">
          <label>目标语言
            <select id="selLang">
              <option value="html" ${selected.targetLang === 'html' ? 'selected' : ''}>HTML / CSS</option>
              <option value="arkui" ${selected.targetLang === 'arkui' ? 'selected' : ''}>鸿蒙 ArkTS</option>
              <option value="swiftui" ${selected.targetLang === 'swiftui' ? 'selected' : ''}>iOS SwiftUI</option>
              <option value="compose" ${selected.targetLang === 'compose' ? 'selected' : ''}>Android Compose</option>
              <option value="all" ${selected.targetLang === 'all' ? 'selected' : ''}>全部语言</option>
            </select>
          </label>
          <label>状态
            <select id="selStatus">
              <option value="pending" ${selected.status === 'pending' ? 'selected' : ''}>⏳ 待实现</option>
              <option value="in_progress" ${selected.status === 'in_progress' ? 'selected' : ''}>🚧 进行中</option>
              <option value="completed" ${selected.status === 'completed' ? 'selected' : ''}>✅ 已完成</option>
            </select>
          </label>
        </div>
        <label>整体需求说明
          <textarea id="inpNotes" rows="2">${esc(selected.notes || '')}</textarea>
        </label>
        <div class="form-actions">
          <button class="btn-primary" id="btnSaveMeta">💾 保存修改</button>
          <button class="btn-danger" id="btnDeleteBundle">删除需求</button>
        </div>
      </div>

      ${item ? `
        <div class="preview-card">
          <div class="preview-head">
            <strong>组件预览：${esc(item.item.name)}</strong>
            ${item.item.notes ? `<span class="muted">${esc(item.item.notes)}</span>` : ''}
          </div>
          ${item.imageDataUrl ? `<div class="img-wrap"><img src="${item.imageDataUrl}" alt="${esc(item.item.name)}" /></div>` : ''}
          ${codeEntries.map(([lang, code]) => `
            <details class="code-block">
              <summary>目标代码 (${esc(lang)})</summary>
              <pre><code>${esc(code)}</code></pre>
            </details>
          `).join('')}
          ${item.blueprint ? `
            <details class="code-block">
              <summary>IR2 轻量蓝图 (blueprint-ir2-lite.json)</summary>
              <pre><code>${esc(item.blueprint)}</code></pre>
            </details>
          ` : ''}
        </div>
      ` : ''}
    `;
  }

  root.innerHTML = `
    <header class="topbar">
      <div class="topbar-left">
        <strong>UI Forge</strong>
        <span class="muted">需求集合 (${state.bundles.length})</span>
      </div>
      <div class="topbar-right">
        <select id="selFilter">
          <option value="all" ${state.filterStatus === 'all' ? 'selected' : ''}>全部状态</option>
          <option value="pending" ${state.filterStatus === 'pending' ? 'selected' : ''}>⏳ 待实现</option>
          <option value="in_progress" ${state.filterStatus === 'in_progress' ? 'selected' : ''}>🚧 进行中</option>
          <option value="completed" ${state.filterStatus === 'completed' ? 'selected' : ''}>✅ 已完成</option>
        </select>
        <button id="btnRefresh">刷新</button>
        ${state.canOpenLinks ? `<button id="btnOpenWeb">🌐 打开加工台</button>` : ''}
      </div>
    </header>
    <div id="statusBar" class="status-bar">${esc(state.statusMsg || '选择需求可由 Agent 自动读取并拆解实现')}</div>
    <main class="layout">
      <section class="pane tree-pane">${treeHtml}</section>
      <section class="pane detail-pane">${detailHtml}</section>
    </main>
  `;

  bindEvents(selected);
}

function bindEvents(selected: BundleSummary | null) {
  document.getElementById('selFilter')?.addEventListener('change', (e) => {
    state.filterStatus = (e.target as HTMLSelectElement).value;
    render();
  });
  document.getElementById('btnRefresh')?.addEventListener('click', refreshBundles);
  document.getElementById('btnOpenWeb')?.addEventListener('click', () => {
    app.openLink({ url: 'http://127.0.0.1:4173' });
  });

  document.querySelectorAll('[data-toggle-bundle]').forEach(el => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-toggle-bundle')!;
      if (state.expandedIds.has(id)) state.expandedIds.delete(id);
      else state.expandedIds.add(id);
      state.selectedBundleId = id;
      state.selectedItemId = null;
      state.itemDetail = null;
      render();
    });
  });

  document.querySelectorAll('[data-select-item]').forEach(el => {
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-remove-item]')) return;
      const [bundleId, itemId] = el.getAttribute('data-select-item')!.split('::');
      loadItemDetail(bundleId, itemId);
    });
  });

  document.querySelectorAll('[data-remove-item]').forEach(el => {
    el.addEventListener('click', async (e) => {
      e.stopPropagation();
      const [bundleId, itemId] = el.getAttribute('data-remove-item')!.split('::');
      await app.callServerTool({ name: 'app_remove_item', arguments: { bundleId, itemId } });
      if (state.selectedItemId === itemId) {
        state.selectedItemId = null;
        state.itemDetail = null;
      }
      await refreshBundles();
      setFeedback('已移除子组件');
    });
  });

  if (selected) {
    document.getElementById('btnSaveMeta')?.addEventListener('click', async () => {
      const title = (document.getElementById('inpTitle') as HTMLInputElement).value;
      const reqLink = (document.getElementById('inpReqLink') as HTMLInputElement).value;
      const targetLang = (document.getElementById('selLang') as HTMLSelectElement).value;
      const status = (document.getElementById('selStatus') as HTMLSelectElement).value;
      const notes = (document.getElementById('inpNotes') as HTMLTextAreaElement).value;
      await app.callServerTool({
        name: 'app_update_bundle_meta',
        arguments: { bundleId: selected.id, title, reqLink, targetLang, status, notes }
      });
      await refreshBundles();
      setFeedback(`已保存需求 ${selected.shortId}`);
    });

    document.getElementById('btnDeleteBundle')?.addEventListener('click', async () => {
      await app.callServerTool({ name: 'app_delete_bundle', arguments: { bundleId: selected.id } });
      state.selectedBundleId = null;
      state.selectedItemId = null;
      state.itemDetail = null;
      await refreshBundles();
      setFeedback(`已删除需求 ${selected.shortId}`);
    });

    document.getElementById('btnSendToAgent')?.addEventListener('click', async () => {
      const text = `请通过 ui-forge 的 get_requirement_bundle 工具读取需求 ${selected.shortId}（${selected.title}），结合关联需求与所有子组件蓝图自动拆解并实现。`;
      await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
      setFeedback(`已发送实现指令给 Agent（${selected.shortId}）`);
    });

    document.getElementById('btnAttachCtx')?.addEventListener('click', async () => {
      await app.updateModelContext({
        content: [{
          type: 'text',
          text: `UI Forge 需求 ${selected.shortId}（${selected.title}），包含 ${selected.items?.length || 0} 个 UI 组件，目标端 ${selected.targetLang}。请调用 get_requirement_bundle(query="${selected.shortId}") 获取完整详情。`,
          _meta: { 'com.google.antigravity/ui': { label: `UI Forge: ${selected.shortId} ${selected.title}` } }
        }]
      });
      setFeedback(`已将需求 ${selected.shortId} 附加到下条消息上下文`);
    });
  }
}

// Register handlers BEFORE connecting so no notification is missed
app.ontoolinput = () => {
  setFeedback('正在加载 UI Forge 需求集合...');
};

app.ontoolresult = (result) => {
  const sc = (result?.structuredContent || {}) as { bundles?: BundleSummary[]; selectedId?: string };
  if (Array.isArray(sc.bundles)) {
    state.bundles = sc.bundles;
    if (sc.selectedId) {
      state.selectedBundleId = sc.selectedId;
      state.expandedIds.add(sc.selectedId);
    } else if (!state.selectedBundleId && state.bundles.length > 0) {
      state.selectedBundleId = state.bundles[0].id;
      state.expandedIds.add(state.bundles[0].id);
    }
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  render();
  await app.connect();
  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  state.canMessage = Boolean(caps?.message);
  state.canContext = Boolean(caps?.updateModelContext);
  state.canOpenLinks = Boolean(caps?.openLinks);

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  if (state.bundles.length === 0) {
    await refreshBundles();
  } else {
    render();
  }
}

init().catch((err) => {
  setFeedback(`连接宿主失败: ${err instanceof Error ? err.message : String(err)}`);
});
