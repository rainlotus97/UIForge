(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const utils = isNode ? require('../ir2-core/utils') : root.IR2.Utils;
  const api = factory(utils);
  if (isNode) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.HandoffEmitter = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils) {
  const { round } = Utils;

  function gcd(a, b) {
    let x = Math.abs(Math.round(a)) || 1;
    let y = Math.abs(Math.round(b)) || 1;
    while (y) {
      const t = x % y;
      x = y;
      y = t;
    }
    return x;
  }

  /**
   * Generate a concise, machine- and human-readable Agent Handoff specification (Markdown)
   * pairing the SoM annotated image (`annotated-for-ocr.png`) with exact layout, text policy,
   * tokens, and cross-platform implementation remarks.
   */
  function emitAgentHandoff(irDoc, options = {}) {
    const vp = irDoc.meta?.viewport || irDoc.root?.layout?.boundingBox || { width: 0, height: 0 };
    const w = Math.round(vp.width || 0);
    const h = Math.round(vp.height || 0);
    const g = gcd(w, h);
    const ratioLabel = (w && h) ? `${Math.round(w / g)}:${Math.round(h / g)}` : 'N/A';
    const scaleMode = options.scaleMode || 'proportional';
    const textPolicyOverride = options.textPolicy || 'auto';
    const scalePct = options.scalePct || 100;
    const absoluteMode = Boolean(options.absoluteMode);

    const texts = [];
    const containers = [];
    const vectors = [];
    const remarks = [];

    function walk(node, parent) {
      const bb = node.layout?.boundingBox || { x: 0, y: 0, width: 0, height: 0 };
      if (node.type === 'Text' && node.text) {
        const ov = node.text.overflowPolicy || { mode: 'wrap', maxLines: 0 };
        const ts = node.text.style || {};
        const provenance = node.meta?.needsOcr
          ? '矢量回退(需看图)'
          : node.meta?.ocrHydrated
            ? 'OCR拟合参考'
            : '原生精确';
        texts.push({
          id: node.id,
          content: node.text.content,
          x: round(bb.x, 1),
          y: round(bb.y, 1),
          w: round(bb.width, 1),
          h: round(bb.height, 1),
          fontSize: ts.fontSize || 14,
          fontWeight: ts.fontWeight || 400,
          color: ts.fill?.color?.value || '-',
          policy: ov.mode === 'ellipsis' ? `ellipsis(maxLines=${ov.maxLines || 1})` : ov.mode,
          role: node.meta?.dataBinding?.role || (parent?.type === 'Row' ? 'inline_label' : 'text'),
          provenance
        });
      } else if (node.type === 'Vector' || node.type === 'Image') {
        vectors.push({
          id: node.id,
          type: node.type,
          assetId: node.media?.assetId || node.id,
          w: round(bb.width, 1),
          h: round(bb.height, 1),
          position: node.layout?.position || 'relative'
        });
      } else if (['Box', 'Row', 'Column', 'Grid', 'Stack', 'Scroll'].includes(node.type)) {
        containers.push({
          id: node.id,
          type: node.type,
          w: round(bb.width, 1),
          h: round(bb.height, 1),
          alignItems: node.layout?.alignItems || null,
          justifyContent: node.layout?.justifyContent || null,
          hasShadow: Boolean(node.style?.shadows?.length),
          clipsContent: Boolean(node.layout?.clipsContent),
          gridCols: node.layout?.grid?.templateColumns?.join(' ') || null
        });
      }

      if (node.meta?.unparsedEffects?.length) {
        remarks.push(`- \`${node.id}\` (${node.type}): 保留 SVG 原生特效 \`${node.meta.unparsedEffects.join(', ')}\`（建议导出对应资产或手动对齐阴影/蒙版）。`);
      }
      if (node.meta?.needsOcr) {
        remarks.push(`- \`${node.id}\`: 仍处于矢量轮廓回退态，请对照标注图确认原文案。`);
      }
      if (node.layout?.clipsContent && node.type !== 'Scroll') {
        remarks.push(`- \`${node.id}\` (${node.type}): 存在裁切边界（overflow: hidden / clipsContent），实现时请保留裁切防止越界光晕或溢出行透出。`);
      }
      if (Array.isArray(node.children)) {
        node.children.forEach(c => walk(c, node));
      }
    }

    if (irDoc.root) walk(irDoc.root, null);

    const lines = [];
    lines.push('# Agent UI 复刻交付规范（IR2 v2.2 Handoff）');
    lines.push('');
    lines.push('> **交付包清单**：`ground-truth.png`（原样渲染图）、`annotated-for-ocr.png`（带节点 ID 标注图）、`design-ir2.json`（完整 IR2 语义树）、`code/*`（HTML / ArkTS / SwiftUI / Compose 同步直出代码）。');
    lines.push('');
    lines.push('## 0. 信息可信度分级与 AI 实现优先级（Accuracy-First）');
    lines.push('- **`[原生精确]`（可直接信赖）**：SVG 原生 `<text>` 文案与字号/颜色、所有节点 `getBoundingClientRect` 精确坐标 `(x, y, w×h)`、纯色/渐变/圆角/边框/阴影参数，以及矢量/位图资产。');
    lines.push('- **`[OCR 拟合参考]`（需对照图片复核）**：转曲文字由 PaddleOCR 识别并经 `TextMetrics` 拟合字号/字重；请先对照 `ground-truth.png` 确认生僻字/空格/字号无误后再定稿。');
    lines.push('- **`[布局推断]`（结构参考）**：`Row / Column / Grid / Stack`、间距与 `overflowPolicy` 为空间推理结果；若某区域布局复杂，优先以 `design-ir2.json` 的精确 `boundingBox` 坐标与 `ground-truth.png` 为准。');
    lines.push('- **推荐复刻流程**：1) 看 `ground-truth.png` 确立视觉基准 → 2) 用 `annotated-for-ocr.png` 核对节点 ID 与转曲文案 → 3) 直接复用 `code/*` 中对应端代码并按比例尺/文字策略微调。');
    lines.push('');
    lines.push('## 1. 画布与比例尺契约');
    lines.push(`- **设计基准尺寸**：\`${w} × ${h}\` px（宽高比约 \`${ratioLabel}\`，当前预览缩放 \`${scalePct}%\`）`);
    lines.push(`- **当前适配模式**：\`${scaleMode}\`${scaleMode === 'proportional' ? '（在 `[0.5x, 2.0x]` 区间按画布比例尺整体等比缩放，禁止局部换行错位）' : '（流体自适应重排，允许长文案折行与弹性伸缩）'}`);
    lines.push(`- **定位模式**：\`${absoluteMode ? 'absolute (绝对锚点)' : 'flow (语义流式布局)'}\``);
    lines.push(`- **全局文字策略**：\`${textPolicyOverride}\``);
    lines.push('');

    lines.push('## 2. 文本节点清单与信息来源（原生 vs OCR 拟合）');
    lines.push('| ID | 来源标注 | 文案内容 | 精确坐标 (x, y, w×h) [原生] | 字号/字重 | 颜色 [原生] | 策略 [推断] | 语义 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const t of texts) {
      const safeContent = String(t.content).replace(/\|/g, '\\|').replace(/\n/g, '↵');
      lines.push(`| ${t.id} | ${t.provenance} | ${safeContent} | (${t.x}, ${t.y}, ${t.w}×${t.h}) | ${t.fontSize}px / ${t.fontWeight} | \`${t.color}\` | \`${t.policy}\` | ${t.role} |`);
    }
    lines.push('');

    lines.push('## 3. 容器与栅格结构摘要');
    for (const c of containers.slice(0, 30)) {
      const extras = [
        c.gridCols ? `columns=[${c.gridCols}]` : null,
        c.alignItems ? `align=${c.alignItems}` : null,
        c.justifyContent ? `justify=${c.justifyContent}` : null,
        c.hasShadow ? 'shadow=true' : null,
        c.clipsContent ? 'clipsContent=true' : null
      ].filter(Boolean).join(', ');
      lines.push(`- \`${c.id}\` (**${c.type}**, ${c.w}×${c.h})${extras ? ` — ${extras}` : ''}`);
    }
    if (containers.length > 30) {
      lines.push(`- ... 其余 ${containers.length - 30} 个子容器详见 \`design-ir2.json\``);
    }
    lines.push('');

    lines.push('## 4. 矢量与位图资产清单');
    if (vectors.length === 0) {
      lines.push('- 无额外矢量/图片资产。');
    } else {
      for (const v of vectors.slice(0, 40)) {
        lines.push(`- \`${v.id}\` (${v.type}, ${v.w}×${v.h}, pos=${v.position}) -> \`${v.assetId}\``);
      }
      if (vectors.length > 40) {
        lines.push(`- ... 其余 ${vectors.length - 40} 项资产详见 \`design-ir2.json\``);
      }
    }
    lines.push('');

    lines.push('## 5. Agent 人工备注与跨端兜底说明');
    if (remarks.length === 0) {
      lines.push('- 所有文本、渐变、边框、圆角、阴影均已完整结构化，可直接按直出代码复刻。');
    } else {
      lines.push(...remarks);
    }
    if (Array.isArray(irDoc.states) && irDoc.states.length > 0) {
      lines.push(`- **交互态**：共 ${irDoc.states.length} 个状态（${irDoc.states.map(s => `\`${s.id}\``).join(', ')}），请保留点击切换与动画过渡。`);
    }

    return lines.join('\n');
  }

  return { emitAgentHandoff };
});
