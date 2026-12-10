(function (ns) {
  const { deepClone } = ns.Utils;
  const { extractL1Scene } = ns.L1Extractor;
  const { buildIR2Document } = ns.LayoutInfer;
  const { validateIR2 } = ns.Validator;
  const {
    exportPng,
    buildCompactManifest,
    buildVlmPrompt,
    applyVlmPatch,
    renderOcrGlyphCrops,
    calibrateOutlinedTextTypography,
    transformKeyValueFields,
    applyStressTestTexts
  } = ns.VlmBridge;
  const { renderIR2ToDOM, emitHtmlDocument } = ns.HtmlEmitter;
  const { emitArkUI } = ns.ArkUiEmitter;
  const { emitSwiftUI } = ns.SwiftUiEmitter;
  const { emitCompose } = ns.ComposeEmitter;
  const { emitAgentHandoff, emitCompactBlueprint, emitAgentSkillMd } = ns.HandoffEmitter;
  const { buildZip, base64DataUrlToBytes } = ns.ZipBuilder;
  const { measureDomSnapshot, verifyFidelity } = ns.DiffEngine;

  const state = {
    rawSvg: '',
    l1Scene: null,
    hydratedIrDoc: null,
    irDoc: null,
    activeMidTab: 'sidebyside',
    activeJsonTab: 'ir2',
    activeStates: {},
    parseToken: 0,
    editingNodeId: null,
    editingOrigFontSize: null,
    bundleItems: [],
    mcpBundles: []
  };

  const els = {
    fileInput: document.getElementById('fileInput'),
    svgInput: document.getElementById('svgInput'),
    jsonOutput: document.getElementById('jsonOutput'),
    status: document.getElementById('status'),
    sandbox: document.getElementById('sandbox'),
    report: document.getElementById('validationReport'),
    badgeScore: document.getElementById('badgeScore'),
    stageOriginal: document.getElementById('stageOriginal'),
    stagePreview: document.getElementById('stagePreview'),
    stageCompareLeft: document.getElementById('stageCompareLeft'),
    stageCompareRight: document.getElementById('stageCompareRight'),
    curtainBaseSvg: document.getElementById('curtainBaseSvg'),
    curtainTopHtml: document.getElementById('curtainTopHtml'),
    curtainDivider: document.getElementById('curtainDivider'),
    curtainControls: document.getElementById('curtainControls'),
    rngCurtain: document.getElementById('rngCurtain'),
    lblCurtain: document.getElementById('lblCurtain'),
    rngOpacity: document.getElementById('rngOpacity'),
    lblOpacity: document.getElementById('lblOpacity'),
    rngScale: document.getElementById('rngScale'),
    lblScale: document.getElementById('lblScale'),
    selScaleMode: document.getElementById('selScaleMode'),
    selTextPolicy: document.getElementById('selTextPolicy'),
    stateBar: document.getElementById('stateBar'),
    chkCompactAssets: document.getElementById('chkCompactAssets'),
    compactAssetsWrap: document.getElementById('compactAssetsWrap'),
    chkAbsoluteMode: document.getElementById('chkAbsoluteMode'),
    chkShowLayoutGuides: document.getElementById('chkShowLayoutGuides'),
    selStressMode: document.getElementById('selStressMode'),
    selKvMode: document.getElementById('selKvMode'),
    overlayLegend: document.getElementById('overlayLegend'),
    previewModeWrap: document.getElementById('previewModeWrap'),
    advancedBar: document.getElementById('advancedBar'),
    patchInput: document.getElementById('patchInput'),
    workspaceGrid: document.getElementById('workspaceGrid'),
    panelLeft: document.getElementById('panelLeft'),
    innerLeft: document.getElementById('innerLeft'),
    stripLeft: document.getElementById('stripLeft'),
    panelRight: document.getElementById('panelRight'),
    innerRight: document.getElementById('innerRight'),
    stripRight: document.getElementById('stripRight'),
    selExportLang: document.getElementById('selExportLang'),
    inpItemName: document.getElementById('inpItemName'),
    inpItemNotes: document.getElementById('inpItemNotes'),
    bundleBar: document.getElementById('bundleBar'),
    lblBundleCount: document.getElementById('lblBundleCount'),
    inpReqTitle: document.getElementById('inpReqTitle'),
    inpReqLink: document.getElementById('inpReqLink'),
    inpReqNotes: document.getElementById('inpReqNotes'),
    bundleItemList: document.getElementById('bundleItemList'),
    mcpPoolList: document.getElementById('mcpPoolList'),
    inlineTextEditor: document.getElementById('inlineTextEditor'),
    inlineEditorTitle: document.getElementById('inlineEditorTitle'),
    inpInlineText: document.getElementById('inpInlineText'),
    inpInlineFontSize: document.getElementById('inpInlineFontSize'),
    selInlineFontWeight: document.getElementById('selInlineFontWeight'),
    chkSyncSameFontSize: document.getElementById('chkSyncSameFontSize')
  };

  function setStatus(msg) {
    els.status.textContent = msg;
  }

  function renderOverlay(rawSvg, flatNodes) {
    els.stageOriginal.innerHTML = rawSvg + '<div class="overlay" id="overlayLayer"></div>';
    const overlay = document.getElementById('overlayLayer');
    const colors = { Text: '#ff4d4f', Vector: '#52c41a', Image: '#52c41a', Box: '#1677ff', Divider: '#faad14' };

    for (const n of flatNodes) {
      const b = n.boundingBox;
      const c = colors[n.type] || '#ccc';
      const el = document.createElement('div');
      el.style.cssText = `position:absolute;left:${b.x}px;top:${b.y}px;width:${b.width}px;height:${Math.max(2, b.height)}px;border:1px solid ${c};`;
      if (n.type === 'Text' || n.type === 'Vector' || n.type === 'Image') {
        const tag = document.createElement('span');
        tag.className = 'box-tag';
        tag.textContent = n.id;
        tag.style.cssText = `top:-12px;left:0;background:${c};color:#fff;`;
        el.appendChild(tag);
      }
      overlay.appendChild(el);
    }
  }

  function updateCurtainStyle() {
    const pct = Number(els.rngCurtain.value);
    const op = Number(els.rngOpacity.value) / 100;
    els.lblCurtain.textContent = `${pct}%`;
    els.lblOpacity.textContent = `${Math.round(op * 100)}%`;
    els.curtainTopHtml.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    els.curtainTopHtml.style.opacity = String(op);
    els.curtainDivider.style.left = `${pct}%`;
  }

  function renderStateControls() {
    const states = state.irDoc?.states || [];
    if (states.length === 0) {
      els.stateBar.classList.add('hidden');
      els.stateBar.innerHTML = '';
      return;
    }
    els.stateBar.classList.remove('hidden');
    els.stateBar.innerHTML = '<strong>交互状态调试：</strong>';
    for (const st of states) {
      const btn = document.createElement('button');
      const active = Boolean(state.activeStates[st.id]);
      btn.className = 'state-btn' + (active ? ' active' : '');
      btn.textContent = `${st.name} (${active ? '已触发' : '默认'})`;
      btn.onclick = () => {
        state.activeStates[st.id] = !state.activeStates[st.id];
        recomputeAndRender();
      };
      els.stateBar.appendChild(btn);
    }
  }

  function highlightNodeInPreview(irId) {
    document.querySelectorAll('.ir2-highlight-pulse').forEach(el => el.classList.remove('ir2-highlight-pulse'));
    document.querySelectorAll(`[data-ir-id="${irId}"]`).forEach(el => {
      el.classList.add('ir2-highlight-pulse');
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    });
  }

  function renderValidationReport(res, fidelityRes) {
    const combinedScore = fidelityRes
      ? Math.round(res.score * 0.4 + fidelityRes.geometryScore * 0.6)
      : res.score;
    const isOk = res.valid && (!fidelityRes || fidelityRes.passed);
    els.badgeScore.textContent = `${isOk ? '通过' : '需关注'} · ${combinedScore} 分`;
    els.badgeScore.className = 'badge ' + (!res.valid ? 'fail' : (res.warnings.length || (fidelityRes && !fidelityRes.passed)) ? 'warn' : 'pass');

    const ef = res.stats.effectsCaptured;
    const glyphCount = res.stats.pendingOcrNodes - (res.stats.pendingOcrWithoutGlyph || 0);
    const lines = [
      `<div class="report-item"><strong>1. 节点树结构：</strong>共 ${res.stats.totalNodes} 节点（容器 ${res.stats.containers} [Grid ${res.stats.gridNodes}] / 文本 ${res.stats.textNodes}${glyphCount > 0 ? ` [矢量字形 ${glyphCount}]` : ''} / 图标 ${res.stats.vectorNodes} / 开关 ${res.stats.switchNodes} / 分割线 ${res.stats.dividerNodes}），资产 ${res.stats.assetCount} 项，Tokens ${res.stats.tokenCount} 项${res.stats.stateCount ? `，交互态 ${res.stats.stateCount} 项` : ''}。</div>`,
      `<div class="report-item"><strong>2. 视觉特效：</strong>渐变 ${ef.gradients} · 边框 ${ef.borders} · 圆角 ${ef.radius} · 毛玻璃 ${ef.blurs} · 阴影 ${ef.shadows}。</div>`
    ];

    if (fidelityRes) {
      const cls = fidelityRes.passed ? 'report-ok' : 'report-warn';
      lines.push(`<div class="report-item ${cls}"><strong>3. 实时几何对齐：</strong>${fidelityRes.passedGeometry}/${fidelityRes.totalChecked} 节点对齐基准（${fidelityRes.geometryScore}%）</div>`);
      if (fidelityRes.geometryDrifts.length > 0) {
        fidelityRes.geometryDrifts.slice(0, 8).forEach(d => {
          lines.push(`<div class="report-item report-warn drift-link" data-highlight-id="${d.id}" title="点击在预览中定位该节点">↳ ${d.id} (${d.type}): Δx=${d.delta.dx}, Δy=${d.delta.dy}, Δw=${d.delta.dw}, Δh=${d.delta.dh}</div>`);
        });
      }
    }

    if (res.errors.length === 0) {
      lines.push('<div class="report-item report-ok">✓ IR2 v2.2 协议契约与资产引用全部合法。</div>');
    } else {
      res.errors.forEach(e => lines.push(`<div class="report-item report-err">✗ ${e}</div>`));
    }

    res.warnings.forEach(w => lines.push(`<div class="report-item report-warn">⚠ ${w}</div>`));
    els.report.innerHTML = lines.join('');

    els.report.querySelectorAll('[data-highlight-id]').forEach(el => {
      el.onclick = () => highlightNodeInPreview(el.dataset.highlightId);
    });
  }

  function currentEmitOptions(doc) {
    const scalePct = Number(els.rngScale.value) / 100;
    const vpW = Math.round((doc?.meta?.viewport?.width || 0) * scalePct);
    return {
      viewportWidth: vpW,
      scalePct: Number(els.rngScale.value),
      scaleMode: els.selScaleMode?.value || 'proportional',
      textPolicy: els.selTextPolicy?.value || 'auto',
      absoluteMode: Boolean(els.chkAbsoluteMode?.checked),
      activeStates: state.activeStates
    };
  }

  function formatOutputForView(doc) {
    if (!doc) return '';
    const emitOpts = currentEmitOptions(doc);
    if (state.activeJsonTab === 'manifest') {
      return JSON.stringify(buildCompactManifest(doc), null, 2);
    }
    if (state.activeJsonTab === 'html') {
      return emitHtmlDocument(doc, emitOpts);
    }
    if (state.activeJsonTab === 'arkui') {
      return emitArkUI(doc, emitOpts);
    }
    if (state.activeJsonTab === 'swiftui') {
      return emitSwiftUI(doc, emitOpts);
    }
    if (state.activeJsonTab === 'compose') {
      return emitCompose(doc, emitOpts);
    }
    if (state.activeJsonTab === 'handoff') {
      return emitAgentHandoff(doc, emitOpts);
    }

    const copy = deepClone(doc);
    if (els.chkCompactAssets.checked && copy.assets) {
      for (const key of Object.keys(copy.assets)) {
        const c = copy.assets[key].content;
        if (typeof c === 'string' && c.length > 90) {
          copy.assets[key].content = c.slice(0, 90) + `... [已折叠，共 ${c.length} 字符]`;
        }
      }
    }
    return JSON.stringify(copy, null, 2);
  }

  function recomputeAndRender() {
    if (!state.hydratedIrDoc || !state.l1Scene) return;

    let doc = deepClone(state.hydratedIrDoc);
    const stressMode = els.selStressMode.value;
    if (stressMode && stressMode !== 'normal') {
      doc = applyStressTestTexts(doc, stressMode);
    }
    doc = transformKeyValueFields(doc, els.selKvMode.value);
    const textPolicy = els.selTextPolicy?.value || 'auto';
    if (textPolicy !== 'auto') {
      (function applyPolicy(node) {
        if (node.type === 'Text' && node.text && !node.meta?.needsOcr) {
          node.text.style = node.text.style || {};
          if (textPolicy === 'nowrap') {
            node.text.overflowPolicy = { mode: 'nowrap', maxLines: 1 };
            node.text.style.whiteSpace = 'nowrap';
            delete node.text.style.maxLines;
            delete node.text.style.textOverflow;
          } else if (textPolicy === 'ellipsis') {
            node.text.overflowPolicy = { mode: 'ellipsis', maxLines: 1 };
            node.text.style.maxLines = 1;
            node.text.style.textOverflow = 'ellipsis';
          } else if (textPolicy === 'wrap') {
            node.text.overflowPolicy = { mode: 'wrap', maxLines: 0 };
            node.text.style.whiteSpace = 'normal';
            node.text.style.wordBreak = 'break-word';
            delete node.text.style.maxLines;
            delete node.text.style.textOverflow;
          }
        }
        if (node.children) node.children.forEach(applyPolicy);
      })(doc.root);
    }
    state.irDoc = doc;

    renderStateControls();

    const scalePct = Number(els.rngScale.value);
    els.lblScale.textContent = `${scalePct}%`;
    const targetW = Math.round(doc.meta.viewport.width * (scalePct / 100));

    const opts = {
      absoluteMode: els.chkAbsoluteMode.checked,
      showGuides: els.chkShowLayoutGuides.checked,
      viewportWidth: targetW,
      scaleMode: els.selScaleMode?.value || 'fluid',
      activeStates: state.activeStates,
      onTriggerState: (stateId) => {
        state.activeStates[stateId] = !state.activeStates[stateId];
        recomputeAndRender();
      }
    };

    els.stageCompareLeft.innerHTML = state.rawSvg;
    renderIR2ToDOM(state.irDoc, els.stageCompareRight, opts);
    renderIR2ToDOM(state.irDoc, els.stagePreview, opts);

    els.curtainBaseSvg.innerHTML = state.rawSvg;
    renderIR2ToDOM(state.irDoc, els.curtainTopHtml, opts);
    updateCurtainStyle();

    // Run live DOM geometry fidelity check when in 100% scale + normal stress + default state
    let fidelityRes = null;
    const isBaselineMode = scalePct === 100 && stressMode === 'normal' && Object.values(state.activeStates).every(v => !v);
    if (isBaselineMode && els.selKvMode.value === 'none') {
      const measureEl = !els.stageCompareRight.closest('.view-pane').classList.contains('hidden')
        ? els.stageCompareRight
        : els.stagePreview;
      if (measureEl && measureEl.firstElementChild) {
        const snap = measureDomSnapshot(state.irDoc, measureEl, { platform: 'web' });
        fidelityRes = verifyFidelity(state.irDoc, snap, { positionTol: 5, sizeTol: 6, textWidthTol: 22 });
      }
    }

    const report = validateIR2(state.irDoc);
    renderValidationReport(report, fidelityRes);
    els.jsonOutput.value = formatOutputForView(state.irDoc);
  }

  async function autoHydrateOutlinedTexts(runToken, platform, s) {
    if (!state.hydratedIrDoc) return;
    const crops = await renderOcrGlyphCrops(state.hydratedIrDoc);
    if (crops.length === 0 || runToken !== state.parseToken) return;

    const endpoints = window.location.protocol === 'file:'
      ? ['http://127.0.0.1:4173/api/ocr']
      : ['/api/ocr'];

    for (const url of endpoints) {
      try {
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items: crops }),
          ...(ctrl ? { signal: ctrl.signal } : {})
        });
        if (timer) clearTimeout(timer);
        if (!resp.ok) continue;
        const data = await resp.json();
        if (runToken !== state.parseToken) return;
        const texts = data && data.texts ? data.texts : {};
        const recognizedKeys = Object.keys(texts);
        if (recognizedKeys.length > 0) {
          const calibrated = await calibrateOutlinedTextTypography(state.hydratedIrDoc, texts);
          if (runToken !== state.parseToken) return;
          const { doc, updatedCount } = applyVlmPatch(state.hydratedIrDoc, calibrated);
          state.hydratedIrDoc = doc;
          recomputeAndRender();
          const st2 = validateIR2(state.irDoc).stats;
          setStatus(`IR2 v2.2 构建完成（来源：${platform}）：已自动识别 ${updatedCount}/${crops.length} 处转曲文案并精确拟合字号/字重，${st2.gridNodes} Grid、${st2.assetCount} 资产、${st2.tokenCount} Tokens。`);
        }
        return;
      } catch (_) { }
    }
    if (runToken === state.parseToken) {
      setStatus(`IR2 v2.2 构建完成（来源：${platform}）：${s.gridNodes} Grid、${s.assetCount} 资产、${s.tokenCount} Tokens（提示：启动 npm run dev 可自动识别转曲文字为原生文本）。`);
    }
  }

  function runPipeline() {
    const raw = els.svgInput.value.trim();
    if (!raw.includes('<svg')) {
      setStatus('未检测到有效的 <svg> 标签。');
      return;
    }

    const runToken = ++state.parseToken;
    state.rawSvg = raw;
    state.activeStates = {};
    els.sandbox.innerHTML = raw;
    const svgEl = els.sandbox.querySelector('svg');
    if (!svgEl) {
      setStatus('SVG DOM 解析失败。');
      return;
    }

    const platform = raw.includes('master_svg') ? 'mastergo' : raw.includes('figma') ? 'figma' : 'svg';
    state.l1Scene = extractL1Scene(svgEl);
    state.hydratedIrDoc = buildIR2Document(state.l1Scene, { sourcePlatform: platform });

    renderOverlay(raw, state.l1Scene.flatNodes);
    recomputeAndRender();

    const s = validateIR2(state.irDoc).stats;
    setStatus(`IR2 v2.2 构建完成（来源：${platform}）：${s.gridNodes} Grid、${s.assetCount} 资产、${s.tokenCount} Tokens、${s.stateCount} 交互态。`);
    if (s.pendingOcrNodes > 0) {
      autoHydrateOutlinedTexts(runToken, platform, s);
    }
  }

  // Event listeners
  els.fileInput.onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      els.svgInput.value = reader.result;
      runPipeline();
    };
    reader.readAsText(file);
  };

  function resetDocument() {
    state.rawSvg = '';
    state.l1Scene = null;
    state.hydratedIrDoc = null;
    state.irDoc = null;
    state.parseToken = (state.parseToken || 0) + 1;
    els.svgInput.value = '';
    els.jsonOutput.value = '';
    if (els.origPreview) els.origPreview.innerHTML = '';
    if (els.irPreview) els.irPreview.innerHTML = '';
    if (els.verifyReport) els.verifyReport.innerHTML = '';
    setStatus('已清空输入与当前 IR2 文档状态。');
  }

  document.getElementById('btnParse').onclick = runPipeline;
  document.getElementById('btnClear').onclick = resetDocument;

  document.getElementById('btnCopyIr').onclick = () => {
    if (!state.irDoc) return;
    const text = state.activeJsonTab === 'ir2' ? JSON.stringify(state.irDoc, null, 2) : els.jsonOutput.value;
    navigator.clipboard?.writeText(text)
      .then(() => setStatus('当前内容已复制到剪贴板。'))
      .catch(() => {
        els.jsonOutput.select();
        document.execCommand('copy');
      });
  };

  document.getElementById('btnDownloadIr').onclick = () => {
    if (!state.irDoc) return;
    const blob = new Blob([JSON.stringify(state.irDoc, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'design-ir2.json';
    a.click();
    setStatus('已下载完整 design-ir2.json。');
  };

  function buildSelectedCodeMap(irDoc, emitOpts, langChoice) {
    const map = {};
    if (langChoice === 'html' || langChoice === 'all') map.html = emitHtmlDocument(irDoc, emitOpts);
    if (langChoice === 'arkui' || langChoice === 'all') map.arkui = emitArkUI(irDoc, emitOpts);
    if (langChoice === 'swiftui' || langChoice === 'all') map.swiftui = emitSwiftUI(irDoc, emitOpts);
    if (langChoice === 'compose' || langChoice === 'all') map.compose = emitCompose(irDoc, emitOpts);
    return map;
  }

  document.getElementById('btnExportHandoff').onclick = async () => {
    if (!state.irDoc || !state.l1Scene) return;
    const langChoice = els.selExportLang ? els.selExportLang.value : 'all';
    setStatus(`正在打包 Agent 交付包 (${langChoice.toUpperCase()})...`);
    const emitOpts = currentEmitOptions(state.irDoc);
    const md = emitAgentHandoff(state.irDoc, emitOpts);
    const skillMd = emitAgentSkillMd(state.irDoc, emitOpts);
    const blueprintJson = JSON.stringify(emitCompactBlueprint(state.irDoc), null, 2);
    const codeMap = buildSelectedCodeMap(state.irDoc, emitOpts, langChoice);
    const irJson = JSON.stringify(state.irDoc, null, 2);

    const [cleanDataUrl, annotatedDataUrl] = await Promise.all([
      exportPng(state.rawSvg, state.l1Scene.flatNodes, state.l1Scene.viewport, {
        annotated: false,
        stripArtboardBg: true,
        tightCrop: true,
        download: false
      }),
      exportPng(state.rawSvg, state.l1Scene.flatNodes, state.l1Scene.viewport, {
        annotated: true,
        allNodes: true,
        download: false
      })
    ]);

    const svgAssetEntries = [];
    const assetsMap = state.irDoc.assets || {};
    for (const [assetId, asset] of Object.entries(assetsMap)) {
      if (asset && asset.kind === 'svg' && typeof asset.content === 'string') {
        svgAssetEntries.push({ name: `assets/${assetId}.svg`, data: asset.content });
      }
    }

    const codeFileNames = {
      html: 'code/index.html',
      arkui: 'code/Component.ets',
      swiftui: 'code/Component.swift',
      compose: 'code/Component.kt'
    };
    const codeEntries = Object.entries(codeMap).map(([k, data]) => ({
      name: codeFileNames[k] || `code/${k}.txt`,
      data
    }));

    const zipBytes = buildZip([
      { name: 'SKILL.md', data: skillMd },
      { name: 'ground-truth.png', data: base64DataUrlToBytes(cleanDataUrl) },
      { name: 'annotated-for-ocr.png', data: base64DataUrlToBytes(annotatedDataUrl) },
      { name: 'AGENT_HANDOFF.md', data: md },
      { name: 'blueprint-ir2-lite.json', data: blueprintJson },
      { name: 'design-ir2.json', data: irJson },
      ...svgAssetEntries,
      ...codeEntries
    ]);

    const blob = new Blob([zipBytes], { type: 'application/zip' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const suffix = langChoice === 'all' ? 'all' : langChoice;
    a.download = `ir2-handoff-${suffix}.zip`;
    a.click();
    setStatus(`已导出交付包 ir2-handoff-${suffix}.zip（目标语言：${langChoice}）。`);
  };

  document.getElementById('btnExportCleanPng').onclick = () => {
    if (!state.l1Scene) return;
    exportPng(state.rawSvg, state.l1Scene.flatNodes, state.l1Scene.viewport, {
      annotated: false,
      stripArtboardBg: true,
      tightCrop: true,
      filename: 'ground-truth.png'
    }).then(() => setStatus('已导出纯净原图 ground-truth.png。'));
  };

  document.getElementById('btnExportOcrPng').onclick = () => {
    if (!state.l1Scene) return;
    exportPng(state.rawSvg, state.l1Scene.flatNodes, state.l1Scene.viewport, {
      annotated: true,
      filename: 'annotated-for-ocr.png'
    }).then(() => setStatus('已导出编号图 annotated-for-ocr.png。'));
  };

  document.getElementById('btnCopyVlmPrompt').onclick = () => {
    if (!state.irDoc) return;
    navigator.clipboard?.writeText(buildVlmPrompt(state.irDoc))
      .then(() => setStatus('VLM 回填 Prompt 已复制到剪贴板。'));
  };

  document.getElementById('btnToggleAdvanced').onclick = () => els.advancedBar.classList.toggle('hidden');
  document.getElementById('btnCloseAdvanced').onclick = () => els.advancedBar.classList.add('hidden');

  document.getElementById('btnFillDemoPatch').onclick = () => {
    const pending = (state.irDoc ? buildCompactManifest(state.irDoc).pendingOcrIds : []);
    const demo = {};
    pending.forEach((id, idx) => {
      demo[id] = idx === 0 ? { content: '2026-04-26 13:00:00', fontSize: 12, role: 'dynamic_value' } : `识别文本_${id}`;
    });
    els.patchInput.value = JSON.stringify(demo, null, 2);
    setStatus('已根据当前待回填 ID 填入示例映射。');
  };

  document.getElementById('btnApplyPatch').onclick = async () => {
    if (!state.hydratedIrDoc) {
      setStatus('请先解析 SVG 生成 IR2，再执行回填。');
      return;
    }
    try {
      const patch = JSON.parse(els.patchInput.value.trim());
      const calibrated = await calibrateOutlinedTextTypography(state.hydratedIrDoc, patch);
      const { doc, updatedCount } = applyVlmPatch(state.hydratedIrDoc, calibrated);
      state.hydratedIrDoc = doc;
      recomputeAndRender();
      setStatus(`VLM 回填完成：已更新 ${updatedCount} 个节点。`);
    } catch (err) {
      setStatus(`回填 JSON 解析失败：${err.message}`);
    }
  };

  els.chkCompactAssets.onchange = () => {
    if (state.irDoc) els.jsonOutput.value = formatOutputForView(state.irDoc);
  };
  els.chkAbsoluteMode.onchange = recomputeAndRender;
  els.chkShowLayoutGuides.onchange = recomputeAndRender;
  els.selStressMode.onchange = recomputeAndRender;
  els.selKvMode.onchange = recomputeAndRender;
  els.rngScale.oninput = recomputeAndRender;
  if (els.selScaleMode) els.selScaleMode.onchange = recomputeAndRender;
  if (els.selTextPolicy) els.selTextPolicy.onchange = recomputeAndRender;
  els.rngCurtain.oninput = updateCurtainStyle;
  els.rngOpacity.oninput = updateCurtainStyle;

  document.querySelectorAll('[data-tab]').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('[data-tab]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeMidTab = btn.dataset.tab;

      document.getElementById('viewSideBySide').classList.toggle('hidden', state.activeMidTab !== 'sidebyside');
      document.getElementById('viewCurtain').classList.toggle('hidden', state.activeMidTab !== 'curtain');
      document.getElementById('viewOverlay').classList.toggle('hidden', state.activeMidTab !== 'overlay');
      document.getElementById('viewPreview').classList.toggle('hidden', state.activeMidTab !== 'preview');
      els.curtainControls.classList.toggle('hidden', state.activeMidTab !== 'curtain');
      els.overlayLegend.classList.toggle('hidden', state.activeMidTab !== 'overlay');
      els.previewModeWrap.classList.toggle('hidden', state.activeMidTab === 'overlay');
    };
  });

  document.querySelectorAll('[data-json-tab]').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('[data-json-tab]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeJsonTab = btn.dataset.jsonTab;
      els.compactAssetsWrap.classList.toggle('hidden', state.activeJsonTab !== 'ir2');
      if (state.irDoc) els.jsonOutput.value = formatOutputForView(state.irDoc);
    };
  });

  // --- 1. Collapsible Left & Right Panels ---
  function setPanelCollapsed(side, collapsed) {
    if (side === 'left') {
      els.panelLeft.classList.toggle('collapsed', collapsed);
      els.innerLeft.classList.toggle('hidden', collapsed);
      els.stripLeft.classList.toggle('hidden', !collapsed);
      els.workspaceGrid.classList.toggle('left-collapsed', collapsed);
    } else {
      els.panelRight.classList.toggle('collapsed', collapsed);
      els.innerRight.classList.toggle('hidden', collapsed);
      els.stripRight.classList.toggle('hidden', !collapsed);
      els.workspaceGrid.classList.toggle('right-collapsed', collapsed);
    }
  }
  document.getElementById('btnCollapseLeft').onclick = () => setPanelCollapsed('left', true);
  document.getElementById('btnExpandLeft').onclick = () => setPanelCollapsed('left', false);
  document.getElementById('btnCollapseRight').onclick = () => setPanelCollapsed('right', true);
  document.getElementById('btnExpandRight').onclick = () => setPanelCollapsed('right', false);

  // --- 2. Direct Inline Text & FontSize Editing on Rendered Stage ---
  function findNodeById(root, id) {
    if (!root) return null;
    if (root.id === id) return root;
    for (const child of root.children || []) {
      const found = findNodeById(child, id);
      if (found) return found;
    }
    return null;
  }

  function closeInlineEditor() {
    state.editingNodeId = null;
    state.editingOrigFontSize = null;
    els.inlineTextEditor.classList.add('hidden');
    document.querySelectorAll('.editing-active').forEach(el => el.classList.remove('editing-active'));
  }

  function openInlineEditor(nodeId) {
    if (!state.irDoc?.root) return;
    const node = findNodeById(state.irDoc.root, nodeId);
    if (!node || node.type !== 'Text') return;

    state.editingNodeId = nodeId;
    const fs = Number(node.text?.style?.fontSize) || 14;
    state.editingOrigFontSize = fs;

    els.inlineEditorTitle.textContent = `编辑文本 ${nodeId}`;
    els.inpInlineText.value = node.text?.content || '';
    els.inpInlineFontSize.value = Math.round(fs);
    els.selInlineFontWeight.value = String(node.text?.style?.fontWeight || 400);
    els.chkSyncSameFontSize.checked = false;
    els.inlineTextEditor.classList.remove('hidden');

    document.querySelectorAll('.editing-active').forEach(el => el.classList.remove('editing-active'));
    document.querySelectorAll(`[data-ir-id="${nodeId}"]`).forEach(el => el.classList.add('editing-active'));
  }

  function handleStageTextClick(e) {
    const target = e.target?.closest?.('[data-ir-type="Text"][data-ir-id]');
    if (!target) return;
    e.stopPropagation();
    openInlineEditor(target.getAttribute('data-ir-id'));
  }

  els.stageCompareRight.addEventListener('click', handleStageTextClick);
  els.stagePreview.addEventListener('click', handleStageTextClick);
  document.getElementById('btnCloseInlineEditor').onclick = closeInlineEditor;
  document.getElementById('btnCancelInlineText').onclick = closeInlineEditor;

  document.getElementById('btnFontMinus').onclick = () => {
    const cur = parseInt(els.inpInlineFontSize.value, 10) || 14;
    els.inpInlineFontSize.value = Math.max(8, cur - 1);
  };
  document.getElementById('btnFontPlus').onclick = () => {
    const cur = parseInt(els.inpInlineFontSize.value, 10) || 14;
    els.inpInlineFontSize.value = Math.min(140, cur + 1);
  };

  document.getElementById('btnSaveInlineText').onclick = () => {
    if (!state.hydratedIrDoc?.root || !state.editingNodeId) return;
    const newText = els.inpInlineText.value;
    const newFs = Math.max(8, Math.min(140, Number(els.inpInlineFontSize.value) || 14));
    const newFw = Number(els.selInlineFontWeight.value) || 400;
    const syncSame = els.chkSyncSameFontSize.checked;
    const origFs = state.editingOrigFontSize;

    let updated = 0;
    function walkAndUpdate(node) {
      if (node.type === 'Text' && node.text) {
        const isTarget = node.id === state.editingNodeId;
        const isSameFs = syncSame && origFs && Math.abs((node.text.style?.fontSize || 14) - origFs) <= 0.5;
        if (isTarget || isSameFs) {
          node.text.style = node.text.style || {};
          if (isTarget && typeof newText === 'string' && newText.trim()) {
            node.text.content = newText;
          }
          const prevFs = node.text.style.fontSize || 14;
          node.text.style.fontSize = newFs;
          if (isTarget) node.text.style.fontWeight = newFw;

          const prevLh = node.text.style.lineHeight?.value;
          if (!prevLh || prevLh < newFs * 1.15 || Math.abs(newFs - prevFs) >= 1) {
            node.text.style.lineHeight = { value: Math.round(newFs * 1.35 * 10) / 10, unit: 'px' };
          }
          if (isTarget) {
            delete node.text.fallbackGlyphAssetId;
            if (node.meta) {
              delete node.meta.needsOcr;
              node.meta.ocrHydrated = true;
              node.meta.provenance = 'manual_inline_edit';
            }
          }
          updated++;
        }
      }
      if (node.children) node.children.forEach(walkAndUpdate);
    }

    walkAndUpdate(state.hydratedIrDoc.root);
    recomputeAndRender();
    closeInlineEditor();
    setStatus(`已保存文本修改（共更新 ${updated} 处），已同步生效到所有预览、代码输出与导出包。`);
  };

  // --- 3. Requirement Bundle Assembly & MCP Push ---
  function getMcpApiBase() {
    return (typeof window !== 'undefined' && window.location?.protocol === 'file:')
      ? 'http://127.0.0.1:4173'
      : '';
  }

  async function buildCurrentBundleItem() {
    const langChoice = els.selExportLang ? els.selExportLang.value : 'html';
    const emitOpts = currentEmitOptions(state.irDoc);
    const cleanDataUrl = await exportPng(state.rawSvg, state.l1Scene.flatNodes, state.l1Scene.viewport, {
      annotated: false,
      stripArtboardBg: true,
      tightCrop: true,
      download: false
    });
    const svgAssets = [];
    for (const [assetId, asset] of Object.entries(state.irDoc.assets || {})) {
      if (asset && asset.kind === 'svg' && typeof asset.content === 'string') {
        svgAssets.push({ id: assetId, content: asset.content });
      }
    }
    const defaultName = `UI组件_${state.bundleItems.length + 1}`;
    return {
      id: `ui_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: (els.inpItemName.value || '').trim() || defaultName,
      notes: (els.inpItemNotes.value || '').trim(),
      targetLang: langChoice,
      viewport: state.irDoc.meta?.viewport || state.l1Scene.viewport,
      irJson: state.irDoc,
      blueprintJson: emitCompactBlueprint(state.irDoc),
      handoffMd: emitAgentHandoff(state.irDoc, emitOpts),
      code: buildSelectedCodeMap(state.irDoc, emitOpts, langChoice),
      svgAssets,
      pngDataUrl: cleanDataUrl
    };
  }

  function renderBundleItems() {
    els.lblBundleCount.textContent = String(state.bundleItems.length);
    if (state.bundleItems.length === 0) {
      els.bundleItemList.textContent = '尚未加入组件。加工好 SVG 并填写名称/备注后点击「+ 加入需求包」。';
      return;
    }
    els.bundleItemList.innerHTML = state.bundleItems.map((it, idx) => (
      `<div class="bundle-row">` +
        `<div><strong>${idx + 1}. ${it.name}</strong> <span style="color:#57606a;">(${it.targetLang})</span>` +
        (it.notes ? `<div style="color:#57606a;">备注：${it.notes}</div>` : '') +
        `</div>` +
        `<button class="mini" data-remove-bundle-item="${idx}">移除</button>` +
      `</div>`
    )).join('');

    els.bundleItemList.querySelectorAll('[data-remove-bundle-item]').forEach(btn => {
      btn.onclick = () => {
        const idx = Number(btn.getAttribute('data-remove-bundle-item'));
        state.bundleItems.splice(idx, 1);
        renderBundleItems();
      };
    });
  }

  async function refreshMcpPool() {
    try {
      const resp = await fetch(`${getMcpApiBase()}/api/mcp/bundles`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      state.mcpBundles = Array.isArray(data.bundles) ? data.bundles : [];
      if (state.mcpBundles.length === 0) {
        els.mcpPoolList.textContent = 'MCP 需求池为空。推送后可直接让 Agent 读取。';
        return;
      }
      els.mcpPoolList.innerHTML = state.mcpBundles.map((b, idx) => (
        `<div class="bundle-row">` +
          `<div><strong>#${idx + 1} [${b.shortId}] ${b.title}</strong> <span style="color:#57606a;">(${b.status} · ${b.items?.length || 0}组件)</span>` +
          (b.reqLink ? `<div style="color:#0969da;">关联: ${b.reqLink}</div>` : '') +
          `</div>` +
          `<button class="mini" data-del-mcp-bundle="${b.id}">删除</button>` +
        `</div>`
      )).join('');

      els.mcpPoolList.querySelectorAll('[data-del-mcp-bundle]').forEach(btn => {
        btn.onclick = async () => {
          const id = btn.getAttribute('data-del-mcp-bundle');
          await fetch(`${getMcpApiBase()}/api/mcp/bundles?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
          refreshMcpPool();
        };
      });
    } catch (err) {
      els.mcpPoolList.textContent = `无法连接本地服务（请使用 npm run dev 启动）：${err.message}`;
    }
  }

  async function pushBundleToMcp(payload) {
    const resp = await fetch(`${getMcpApiBase()}/api/mcp/bundles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data.bundle;
  }

  document.getElementById('btnToggleBundleBar').onclick = () => {
    const willShow = els.bundleBar.classList.contains('hidden');
    els.bundleBar.classList.toggle('hidden');
    if (willShow) refreshMcpPool();
  };
  document.getElementById('btnCloseBundleBar').onclick = () => els.bundleBar.classList.add('hidden');
  document.getElementById('btnRefreshMcpPool').onclick = refreshMcpPool;
  document.getElementById('btnClearBundle').onclick = () => {
    state.bundleItems = [];
    renderBundleItems();
  };

  document.getElementById('btnAddToBundle').onclick = async () => {
    if (!state.irDoc || !state.l1Scene) {
      setStatus('请先解析 SVG 生成 IR2，再加入需求包。');
      return;
    }
    try {
      const item = await buildCurrentBundleItem();
      state.bundleItems.push(item);
      renderBundleItems();
      els.bundleBar.classList.remove('hidden');
      setStatus(`已将「${item.name}」加入当前需求包（共 ${state.bundleItems.length} 个组件）。`);
    } catch (err) {
      setStatus(`加入需求包失败：${err.message}`);
    }
  };

  document.getElementById('btnPushMcp').onclick = async () => {
    if (state.bundleItems.length === 0) {
      setStatus('当前需求包为空，请先点击「+ 加入需求包」。');
      return;
    }
    try {
      const langChoice = els.selExportLang ? els.selExportLang.value : 'html';
      const title = (els.inpReqTitle.value || '').trim() || `UI需求_${new Date().toLocaleTimeString()}`;
      const saved = await pushBundleToMcp({
        title,
        reqLink: (els.inpReqLink.value || '').trim(),
        notes: (els.inpReqNotes.value || '').trim(),
        targetLang: langChoice,
        items: state.bundleItems
      });
      state.bundleItems = [];
      renderBundleItems();
      await refreshMcpPool();
      setStatus(`🚀 已推送需求包「${saved.title}」(${saved.shortId}) 到 MCP 需求池！可直接让 Agent 读取实现，无需复制文案。`);
    } catch (err) {
      setStatus(`推送 MCP 失败（请确认已运行 npm run dev）：${err.message}`);
    }
  };

  document.getElementById('btnQuickPushMcp').onclick = async () => {
    if (!state.irDoc || !state.l1Scene) {
      setStatus('请先解析 SVG 生成 IR2，再推送到 MCP。');
      return;
    }
    try {
      const item = await buildCurrentBundleItem();
      const saved = await pushBundleToMcp({
        title: (els.inpReqTitle.value || '').trim() || item.name,
        reqLink: (els.inpReqLink.value || '').trim(),
        notes: (els.inpReqNotes.value || '').trim() || item.notes,
        targetLang: item.targetLang,
        items: [item]
      });
      els.bundleBar.classList.remove('hidden');
      await refreshMcpPool();
      setStatus(`⚡ 已将「${item.name}」直接推送到 MCP (${saved.shortId})！`);
    } catch (err) {
      setStatus(`推送 MCP 失败（请确认已运行 npm run dev）：${err.message}`);
    }
  };

  // Keep workbench empty by default; user can load sample fixtures or paste SVG manually
})(window.IR2);
