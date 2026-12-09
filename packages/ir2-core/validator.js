(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.Validator = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  const VALID_NODE_TYPES = new Set([
    'Box', 'Row', 'Column', 'Grid', 'Stack', 'Scroll',
    'Text', 'Image', 'Vector', 'Divider', 'Spacer',
    'Button', 'Input', 'TextArea', 'Switch', 'Checkbox', 'Slider', 'Progress',
    'Canvas', 'ComponentInstance'
  ]);

  const VALID_RENDER_MODES = new Set(['native', 'rasterize_bg', 'rasterize_full', 'svg_inline']);
  const VALID_RESPONSIVE_POLICIES = new Set(['fixed', 'fluid', 'proportional']);
  const VALID_OVERFLOW_MODES = new Set(['ellipsis', 'wrap', 'shrink', 'nowrap']);

  function validateIR2(doc) {
    const errors = [];
    const warnings = [];
    const stats = {
      totalNodes: 0,
      containers: 0,
      gridNodes: 0,
      textNodes: 0,
      kvBoundNodes: 0,
      pendingOcrNodes: 0,
      pendingOcrWithoutGlyph: 0,
      vectorNodes: 0,
      imageNodes: 0,
      dividerNodes: 0,
      switchNodes: 0,
      stackNodes: 0,
      fixedTextContainers: 0,
      stateCount: Array.isArray(doc?.states) ? doc.states.length : 0,
      transitionCount: Array.isArray(doc?.transitions) ? doc.transitions.length : 0,
      tokenCount: doc?.tokens ? (doc.tokens.colors?.length || 0) + (doc.tokens.typography?.length || 0) : 0,
      assetCount: doc && doc.assets ? Object.keys(doc.assets).length : 0,
      effectsCaptured: { gradients: 0, borders: 0, blurs: 0, shadows: 0, radius: 0 },
      unparsedCount: 0
    };

    if (!doc || (doc.schemaVersion !== '2.2.0' && doc.schemaVersion !== '2.0.0')) {
      errors.push('顶层 schemaVersion 必须为 "2.2.0"。');
    }
    if (!doc?.meta?.viewport || doc.meta.viewport.width <= 0 || doc.meta.viewport.height <= 0) {
      errors.push('meta.viewport 缺失或尺寸无效。');
    }
    if (!doc?.root) {
      errors.push('缺少 root 根节点。');
      return { valid: false, score: 0, errors, warnings, stats };
    }
    if (doc.schemaVersion === '2.2.0' && !doc.tokens) {
      warnings.push('缺少顶层 tokens 设计变量表。');
    }

    const seenIds = new Set();

    function checkNode(node, path) {
      stats.totalNodes++;

      if (!node.id) errors.push(`${path}: 节点缺少 id。`);
      else if (seenIds.has(node.id)) errors.push(`${path}: 节点 id 重复 (${node.id})。`);
      else seenIds.add(node.id);

      if (!VALID_NODE_TYPES.has(node.type)) errors.push(`${path} (${node.id}): 非法节点类型 "${node.type}"。`);

      const bb = node.layout?.boundingBox;
      if (!bb || !Number.isFinite(bb.x) || !Number.isFinite(bb.y) || !Number.isFinite(bb.width) || !Number.isFinite(bb.height) || bb.width < 0 || bb.height < 0) {
        errors.push(`${path} (${node.id}): 缺少合法的 layout.boundingBox。`);
      }
      if (node.layout?.gap !== undefined && (!Number.isFinite(node.layout.gap) || node.layout.gap < 0)) {
        errors.push(`${path} (${node.id}): layout.gap 必须为非负有限数字。`);
      }
      if (node.layout?.padding) {
        const pad = node.layout.padding;
        for (const side of ['top', 'right', 'bottom', 'left']) {
          if (pad[side] !== undefined && (!Number.isFinite(pad[side]) || pad[side] < 0)) {
            errors.push(`${path} (${node.id}): layout.padding.${side} 必须为非负有限数字。`);
          }
        }
      }

      if (node.layout?.responsive && !VALID_RESPONSIVE_POLICIES.has(node.layout.responsive.policy)) {
        errors.push(`${path} (${node.id}): 非法的 layout.responsive.policy="${node.layout.responsive.policy}"。`);
      }

      if (!node.meta || !VALID_RENDER_MODES.has(node.meta.renderMode)) {
        errors.push(`${path} (${node.id}): 非法的 meta.renderMode。`);
      }

      if (['Box', 'Row', 'Column', 'Grid', 'Stack', 'Scroll'].includes(node.type)) {
        stats.containers++;
        if (node.type === 'Stack') stats.stackNodes++;
        if (node.type === 'Grid') {
          stats.gridNodes++;
          if (!node.layout.grid?.templateColumns?.length) {
            errors.push(`${path} (${node.id}): Grid 容器缺少 layout.grid.templateColumns。`);
          }
        }
        if (
          node.children?.length === 1 &&
          node.children[0].type === 'Text' &&
          node.layout.width?.mode === 'fixed' &&
          node.layout.width.value < 160
        ) {
          stats.fixedTextContainers++;
        }
      }

      if (node.type === 'Switch') stats.switchNodes++;
      if (node.meta?.dataBinding) stats.kvBoundNodes++;

      if (node.type === 'Text') {
        stats.textNodes++;
        if (!node.text || typeof node.text.content !== 'string') {
          errors.push(`${path} (${node.id}): Text 节点缺少 text.content。`);
        }
        if (!node.text?.style?.fill) {
          errors.push(`${path} (${node.id}): Text 节点缺少 text.style.fill。`);
        }
        if (node.text?.overflowPolicy && !VALID_OVERFLOW_MODES.has(node.text.overflowPolicy.mode)) {
          errors.push(`${path} (${node.id}): 非法的 text.overflowPolicy.mode="${node.text.overflowPolicy.mode}"。`);
        }
        if (node.meta?.needsOcr) {
          stats.pendingOcrNodes++;
          if (!node.text?.fallbackGlyphAssetId) stats.pendingOcrWithoutGlyph++;
        }
      }

      if (node.type === 'Vector' || node.type === 'Image') {
        if (node.type === 'Vector') stats.vectorNodes++;
        else stats.imageNodes++;
        const aid = node.media?.assetId;
        if (!aid || !doc.assets || !doc.assets[aid]) {
          errors.push(`${path} (${node.id}): 悬空资产引用 media.assetId="${aid}"。`);
        }
      }

      if (node.type === 'Divider') stats.dividerNodes++;

      if (node.style) {
        if (Array.isArray(node.style.fills)) {
          for (const f of node.style.fills) {
            if (f.type === 'linearGradient' || f.type === 'radialGradient') stats.effectsCaptured.gradients++;
            if (f.type === 'image' && (!doc.assets || !doc.assets[f.assetId])) {
              errors.push(`${path} (${node.id}): fills 中存在悬空图片资产引用 "${f.assetId}"。`);
            }
          }
        }
        if (node.style.border) stats.effectsCaptured.borders++;
        if (node.style.backdropFilters?.length || node.style.filters?.length) stats.effectsCaptured.blurs++;
        if (node.style.shadows?.length) stats.effectsCaptured.shadows++;
        if (node.style.borderRadius) stats.effectsCaptured.radius++;
      }

      if (node.meta?.unparsedEffects?.length) {
        stats.unparsedCount += node.meta.unparsedEffects.length;
        warnings.push(`${node.id}: 保留了 ${node.meta.unparsedEffects.length} 项未结构化特效（已切换 renderMode="${node.meta.renderMode}"）。`);
      }

      if (Array.isArray(node.children)) {
        node.children.forEach((child, idx) => checkNode(child, `${path}.children[${idx}]`));
      }
    }

    checkNode(doc.root, 'root');

    // Validate state patch references
    if (Array.isArray(doc.states)) {
      for (const st of doc.states) {
        if (st.triggerNodeId && !seenIds.has(st.triggerNodeId)) {
          warnings.push(`State "${st.id}" 引用的 triggerNodeId="${st.triggerNodeId}" 不在节点树中。`);
        }
        for (const p of st.patches || []) {
          if (p.targetId && !seenIds.has(p.targetId)) {
            warnings.push(`State "${st.id}" 的 patch targetId="${p.targetId}" 不在节点树中。`);
          }
        }
      }
    }

    if (stats.pendingOcrWithoutGlyph > 0) {
      warnings.push(`检测到 ${stats.pendingOcrWithoutGlyph} 个轮廓文字待 VLM 回填文案。`);
    }
    if (stats.fixedTextContainers > 0) {
      warnings.push(`有 ${stats.fixedTextContainers} 个文本包裹容器仍为 fixed 固定宽度，长文案可能溢出。`);
    }
    if (stats.containers > 0 && stats.stackNodes / stats.containers > 0.35) {
      warnings.push(`Stack 层叠容器占比较高 (${stats.stackNodes}/${stats.containers})。`);
    }
    if (stats.totalNodes <= 1) errors.push('节点树几乎为空。');

    let score = 100;
    score -= errors.length * 25;
    score -= stats.pendingOcrWithoutGlyph > 0 ? 8 : 0;
    score -= stats.fixedTextContainers * 4;
    score -= Math.min(15, stats.unparsedCount * 5);
    score = Math.max(0, score);

    return { valid: errors.length === 0, score, errors, warnings, stats };
  }

  return { validateIR2 };
});
