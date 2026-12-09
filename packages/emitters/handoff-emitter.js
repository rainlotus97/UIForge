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
    const canvases = [];
    const remarks = [];

    function walk(node, parent) {
      const bb = node.layout?.boundingBox || { x: 0, y: 0, width: 0, height: 0 };
      if (node.type === 'Canvas') {
        canvases.push({
          id: node.id,
          name: node.name || node.id,
          w: round(bb.width, 1),
          h: round(bb.height, 1),
          hint: node.meta?.canvasHint || '复杂图形/图表区域，几何转换不可信，请对照 ground-truth.png 使用原生 Canvas/图表库实现。'
        });
      } else if (node.type === 'Text' && node.text) {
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
          lineHeight: ts.lineHeight?.value ? `${ts.lineHeight.value}px` : 'auto',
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
    lines.push('- **`[原生精确]`（可直接信赖）**：SVG 原生 `<text>` 文案与字号/行高/颜色、所有节点 `getBoundingClientRect` 精确坐标 `(x, y, w×h)`、纯色/渐变/圆角/边框/阴影参数，以及矢量/位图资产。');
    lines.push('- **`[OCR 拟合参考]`（需对照图片复核）**：转曲文字由 PaddleOCR 识别并经 `TextMetrics` 拟合字号/字重；请先对照 `ground-truth.png` 确认生僻字/空格/字号无误后再定稿。');
    lines.push('- **`[布局推断]`（结构参考）**：`Row / Column / Grid / Stack`、对称化/行框补偿后的间距与 `overflowPolicy` 为空间推理结果；以独立组件外层自适应 + 内部比例放缩为优先，避免锁死外层宽高导致溢出。');
    lines.push('- **`[不可信区域 / Canvas]`（禁止照搬转换）**：复杂图表/自定义绘图区域转换结果不可信，请直接看 `ground-truth.png` 用目标端原生 Canvas / 图表组件重绘。');
    lines.push('- **推荐复刻流程**：1) 看 `ground-truth.png` 确立视觉基准 → 2) 用 `annotated-for-ocr.png` 核对节点 ID 与转曲文案 → 3) 优先使用解耦后的 `Props/Callbacks` 契约与 `code/*` 中对应端代码微调。');
    lines.push('');
    lines.push('## 1. 画布与比例尺契约');
    lines.push(`- **设计基准尺寸**：\`${w} × ${h}\` px（宽高比约 \`${ratioLabel}\`，当前预览缩放 \`${scalePct}%\`）`);
    if (irDoc.meta?.designBaseUnitPx) {
      lines.push(`- **推导设计基数**：\`${irDoc.meta.designBaseUnitPx}px\`（已完成行框补偿、对称性归并与预算守恒校验）`);
    }
    lines.push(`- **当前适配模式**：\`${scaleMode}\`${scaleMode === 'proportional' ? '（在 `[0.5x, 2.0x]` 区间按组件/画布比例尺整体等比缩放，禁止局部换行错位）' : '（流体自适应重排，允许长文案折行与弹性伸缩）'}`);
    lines.push(`- **定位模式**：\`${absoluteMode ? 'absolute (绝对锚点)' : 'flow (语义流式布局)'}\``);
    lines.push(`- **全局文字策略**：\`${textPolicyOverride}\``);
    lines.push('');

    const contract = irDoc.componentContract;
    if (contract && (contract.props?.length || contract.callbacks?.length || irDoc.meta?.repeaters?.length)) {
      lines.push('## 1.5 组件解耦契约（Props / Callbacks / Repeaters）');
      if (contract.props?.length) {
        lines.push('- **入参 Props**：' + contract.props.map(p => `\`${p.name}: ${p.type}\``).join(', '));
      }
      if (contract.callbacks?.length) {
        lines.push('- **上抛回调 Callbacks**：' + contract.callbacks.map(c => `\`${c.name}(${(c.params || []).join(', ')})\``).join(', '));
      }
      if (irDoc.meta?.repeaters?.length) {
        for (const r of irDoc.meta.repeaters) {
          lines.push(`- **循环折叠模板 Repeater**：\`${r.containerId}\` 包含 ${r.itemCount} 个同构子项（以 \`${r.templateNodeId}\` 为模板，入参 \`${r.propName}\`）`);
        }
      }
      lines.push('');
    }

    if (canvases.length > 0) {
      lines.push('## 1.6 不可信 Canvas / 复杂绘图区域（需 AI 视觉识别重绘）');
      for (const cv of canvases) {
        lines.push(`- \`${cv.id}\` (${cv.name}, ${cv.w}×${cv.h})：**[不可信]** ${cv.hint}`);
      }
      lines.push('');
    }

    lines.push('## 2. 文本节点清单与信息来源（原生 vs OCR 拟合）');
    lines.push('| ID | 来源标注 | 文案内容 | 精确坐标 (x, y, w×h) [原生] | 字号/行高/字重 | 颜色 [原生] | 策略 [推断] | 语义 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const t of texts) {
      const safeContent = String(t.content).replace(/\|/g, '\\|').replace(/\n/g, '↵');
      lines.push(`| ${t.id} | ${t.provenance} | ${safeContent} | (${t.x}, ${t.y}, ${t.w}×${t.h}) | ${t.fontSize}px / ${t.lineHeight} / ${t.fontWeight} | \`${t.color}\` | \`${t.policy}\` | ${t.role} |`);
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

  /**
   * Generate a token-optimized IR2-Lite Component Blueprint (JSON) that strips
   * redundant boundingBoxes and folds repeated subtrees for minimal AI context usage.
   */
  function emitCompactBlueprint(irDoc) {
    function pruneNode(node) {
      if (!node) return null;
      // Fold non-template repeater duplicates to save tokens
      if (node.meta?.repeaterIndex !== undefined && node.meta.repeaterIndex > 0) {
        return null;
      }
      const L = node.layout || {};
      const out = {
        id: node.id,
        type: node.type,
        trust: node.meta?.trustLevel || 'normalized_flow'
      };
      if (node.name) out.name = node.name;
      if (L.padding) out.padding = L.padding;
      if (L.gap) out.gap = L.gap;
      if (L.alignItems) out.alignItems = L.alignItems;
      if (L.justifyContent) out.justifyContent = L.justifyContent;
      if (L.position === 'absolute' && L.inset) out.inset = L.inset;
      if (node.style?.fills?.length) out.fills = node.style.fills;
      if (node.style?.borderRadius) out.radius = node.style.borderRadius;
      if (node.style?.border) out.border = node.style.border;
      if (node.type === 'Text' && node.text) {
        out.text = {
          content: node.text.content,
          fontSize: node.text.style?.fontSize,
          lineHeight: node.text.style?.lineHeight?.value,
          fontWeight: node.text.style?.fontWeight,
          color: node.text.style?.fill?.color?.value,
          provenance: node.meta?.provenance || (node.meta?.needsOcr ? 'needs_ocr' : 'svg_native'),
          ...(node.text.ocrConfidence !== undefined ? { confidence: node.text.ocrConfidence } : {})
        };
      }
      if (node.type === 'Vector') {
        const vid = node.assetId || node.media?.assetId;
        if (vid) out.assetPath = `assets/${vid}.svg`;
        out.size = { width: L.boundingBox?.width, height: L.boundingBox?.height };
      }
      if (node.type === 'Canvas') {
        out.canvasHint = node.meta?.canvasHint;
        if (node.chartMeta) out.chartMeta = node.chartMeta;
        const cid = node.assetId || node.media?.assetId;
        if (cid) out.assetPath = `assets/${cid}.svg`;
        out.size = { width: L.boundingBox?.width, height: L.boundingBox?.height };
      }
      if (node.meta?.repeater) out.repeater = node.meta.repeater;
      if (Array.isArray(node.children) && node.children.length > 0) {
        const kids = node.children.map(pruneNode).filter(Boolean);
        if (kids.length) out.children = kids;
      }
      return out;
    }

    return {
      schemaVersion: irDoc.schemaVersion,
      viewport: irDoc.meta?.viewport,
      designBaseUnitPx: irDoc.meta?.designBaseUnitPx || 4,
      tokens: irDoc.tokens,
      componentContract: irDoc.componentContract,
      tree: pruneNode(irDoc.root)
    };
  }

  /**
   * Generate a standardized SKILL.md instruction file for AI coding agents
   * consuming the handoff ZIP package (ground-truth.png + blueprint-ir2-lite.json + assets/*.svg).
   */
  function emitAgentSkillMd(irDoc, options = {}) {
    const vp = irDoc?.meta?.viewport || { width: 0, height: 0 };
    const contract = irDoc?.componentContract || {};
    const propsCount = Array.isArray(contract.props) ? contract.props.length : 0;
    const cbCount = Array.isArray(contract.callbacks) ? contract.callbacks.length : 0;
    const targetPlatform = options.targetPlatform || 'HTML/CSS / ArkUI / SwiftUI / Compose';

    return [
      '---',
      'name: ir2-component-implementation',
      'description: Build a pure, decoupled, responsive UI component from this IR2 handoff bundle (ground-truth.png + blueprint-ir2-lite.json + assets/*.svg).',
      '---',
      '',
      '# IR2 纯组件化交付执行协议 (AI Skill)',
      '',
      '## 1. 交付包文件索引（按此顺序读取，最省 Token）',
      '1. **`ground-truth.png`（唯一视觉真理）**：已去除画板白底、外阴影与溢出光晕的透明紧裁剪原图，所有视觉细节以此图为准。',
      '2. **`blueprint-ir2-lite.json`（确定性结构蓝图）**：已通过几何与 Schema 校验的布局树（含 `Column`/`Row`/`Grid`、`padding`/`gap`、设计 `tokens`、`fontSize`/`lineHeight`、`Repeater` 模板、`componentContract`、`chartMeta` 与 `assetPath`）。**优先读取此文件，无需加载庞大的 `design-ir2.json`。**',
      '3. **`assets/*.svg`（独立矢量图标资产）**：所有小图标与自定义矢量图均已导出为独立 `.svg` 文件，代码中按 `assetPath` 直接引用，禁止手写或猜测 `<path>` 路径。',
      '4. **`annotated-for-ocr.png`（仅作辅助核对）**：当 `blueprint-ir2-lite.json` 中存在 `provenance: "needs_ocr"` 或低置信度文本时，对照红框 ID 核对真实文案。',
      '',
      '## 2. 纯组件化与解耦硬性规范',
      `- **禁止绑定具体业务页面**：将当前设计实现为独立可复用组件（当前契约已提取 ${propsCount} 个入参 Props、${cbCount} 个交互回调 Callbacks）。`,
      '- **数据驱动 + 回调上抛**：所有动态文本、数值、状态、列表项（尤其是标有 `repeater` 的同构行/网格）必须通过 `props` 循环渲染；所有点击/切换/筛选交互通过 `onXxx` 回调传出，并提供一份默认 Mock Props 以便独立预览与单测。',
      '- **空值与超长文本兜底**：对关键数值设置缺省展示（如 `--`）与合理的弹性空间（单行数值不截断、长标题支持安全换行或省略）。',
      '',
      '## 3. 跨端布局与图表规范（目标端：' + targetPlatform + '）',
      `- **基准尺寸与等比/流体自适应**：设计基准画布为 \`${vp.width}x${vp.height}\`。外层宽高变化时，优先使用 Flex/Grid 弹性布局与 \`Repeater\`；卡片/仪表盘容器支持等比缩放（\`componentScale\`）防止内部撑破。`,
      '- **布局优先级（严禁滥用绝对定位）**：一律优先使用 `Row` / `Column` / `Grid` + 居中对齐（`alignItems: center`）+ `padding`/`gap`；Web/Flutter/Compose 禁止用 `position: absolute` 堆砌普通行；鸿蒙 ArkUI 允许仅在真实叠层处使用原生 `Stack`。',
      '- **Canvas / 图表区域**：任何 `type: "Canvas"`（含 `chartMeta`）的节点均代表动态数据图表，必须对照 `ground-truth.png` 与 `chartMeta`（`chartKind`、`seriesColors`、`axisLabels`）使用原生 Canvas / ECharts / 图表组件实现可交互图表，禁止照搬静态矩形或路径。',
      '',
      '## 4. 四步执行与自检清单',
      '1. 读取 `ground-truth.png` + `blueprint-ir2-lite.json`（确认布局结构、`tokens` 与 `componentContract`）。',
      '2. 声明组件 `Props` 与 `Callbacks` 类型接口（含默认 Mock 数据）。',
      '3. 使用 `Flex`/`Grid` 实现骨架，直接引用 `assets/*.svg` 图标，用循环实现 `Repeater`，用图表组件实现 `Canvas`。',
      '4. 对照 `ground-truth.png` 验收：字号/行高/字重一致、上下左右对称留白一致、圆角/背景/边框无遗漏、缩放不变形。'
    ].join('\n');
  }

  return { emitAgentHandoff, emitCompactBlueprint, emitAgentSkillMd };
});
