(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const utils = isNode ? require('../ir2-core/utils') : root.IR2.Utils;
  const api = factory(utils);
  if (isNode) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.HtmlEmitter = api;
    root.IR2.Previewer = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils) {
  const { normalizeColor, deepClone, escapeXml } = Utils;

  const BASE_EMITTER_CSS = `
.ir2-root { font-family: "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.ir2-root, .ir2-root * { box-sizing: border-box; }
.ir2-scale-frame { position: relative; box-sizing: border-box; flex-shrink: 0; }
.ir2-grad-border { position: relative; }
.ir2-grad-border::before {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  padding: var(--ir2-gb-w, 1px);
  background: var(--ir2-gb-bg, transparent);
  -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
  -webkit-mask-composite: xor;
  mask-composite: exclude;
  pointer-events: none;
  z-index: 1;
}
.ir2-clickable { cursor: pointer; }
.ir2-hidden { display: none !important; }
.ir2-scroll { scrollbar-width: thin; scrollbar-color: rgba(255,255,255,0.22) transparent; }
.ir2-scroll::-webkit-scrollbar { width: 5px; height: 5px; }
.ir2-scroll::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.22); border-radius: 999px; }
`.trim();

  function paintToCssBackground(paint, assets, asImageLayer = false, targetBox = null) {
    if (!paint) return '';
    const op = paint.opacity ?? 1;
    if (paint.type === 'solid') {
      const c = normalizeColor(paint.color.value, op) || 'transparent';
      return asImageLayer ? `linear-gradient(${c}, ${c})` : c;
    }
    if (paint.type === 'linearGradient') {
      let tStart = 0;
      let tSpan = 1;
      if (paint.startPoint && paint.endPoint && targetBox && targetBox.width > 0 && targetBox.height > 0) {
        const w = targetBox.width;
        const h = targetBox.height;
        const rad = (((paint.angle ?? 90) - 90) * Math.PI) / 180;
        const ux = Math.cos(rad);
        const uy = Math.sin(rad);
        const halfCssLen = (Math.abs(ux) * w + Math.abs(uy) * h) / 2;
        if (halfCssLen > 1e-4) {
          const cx = w * 0.5;
          const cy = h * 0.5;
          const d1 = (paint.startPoint.x * w - cx) * ux + (paint.startPoint.y * h - cy) * uy;
          const d2 = (paint.endPoint.x * w - cx) * ux + (paint.endPoint.y * h - cy) * uy;
          tStart = (d1 + halfCssLen) / (2 * halfCssLen);
          tSpan = (d2 + halfCssLen) / (2 * halfCssLen) - tStart;
        }
      }
      const stops = (paint.stops || []).map(s => {
        const pos = Math.round((tStart + s.position * tSpan) * 100);
        return `${normalizeColor(s.color.value, op) || s.color.value} ${pos}%`;
      });
      return `linear-gradient(${paint.angle}deg, ${stops.join(', ')})`;
    }
    if (paint.type === 'radialGradient') {
      const stops = (paint.stops || []).map(s => `${normalizeColor(s.color.value, op) || s.color.value} ${Math.round(s.position * 100)}%`);
      const cx = Math.round((paint.center?.x ?? 0.5) * 100);
      const cy = Math.round((paint.center?.y ?? 0.5) * 100);
      return `radial-gradient(${paint.shape || 'circle'} at ${cx}% ${cy}%, ${stops.join(', ')})`;
    }
    if (paint.type === 'image' && assets?.[paint.assetId]?.content) {
      let src = assets[paint.assetId].content;
      if (op < 0.995) {
        const svgWrap = `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" preserveAspectRatio="none"><image href="${src}" width="100%" height="100%" preserveAspectRatio="xMidYMid slice" opacity="${op}"/></svg>`;
        src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgWrap)}`;
      }
      return `url("${src}") center / ${paint.objectFit || 'cover'} no-repeat`;
    }
    return '';
  }

  function filtersToCss(list) {
    return (list || []).map(f => {
      if (f.type === 'blur') return `blur(${f.radius}px)`;
      if (f.type === 'brightness') return `brightness(${f.value})`;
      if (f.type === 'contrast') return `contrast(${f.value})`;
      if (f.type === 'saturate') return `saturate(${f.value})`;
      if (f.type === 'grayscale') return `grayscale(${f.value})`;
      if (f.type === 'hueRotate') return `hue-rotate(${f.deg}deg)`;
      if (f.type === 'invert') return `invert(${f.value})`;
      if (f.type === 'sepia') return `sepia(${f.value})`;
      return '';
    }).filter(Boolean).join(' ');
  }

  function transformToCss(tr) {
    if (!tr) return '';
    const parts = [];
    // translateX/Y is already baked into layout.boundingBox via getBoundingClientRect()
    if (tr.scale) parts.push(`scale(${tr.scale.x ?? 1}, ${tr.scale.y ?? 1})`);
    if (tr.rotate) parts.push(`rotate(${tr.rotate.z || 0}deg)`);
    if (tr.skew) {
      if (tr.skew.x) parts.push(`skewX(${tr.skew.x}deg)`);
      if (tr.skew.y) parts.push(`skewY(${tr.skew.y}deg)`);
    }
    if (Array.isArray(tr.matrix) && tr.matrix.length === 6) {
      const [a, b, c, d] = tr.matrix;
      const isIdentity = Math.abs(a - 1) < 1e-4 && Math.abs(b) < 1e-4 && Math.abs(c) < 1e-4 && Math.abs(d - 1) < 1e-4;
      if (!isIdentity) {
        parts.push(`matrix(${a}, ${b}, ${c}, ${d}, 0, 0)`);
      }
    }
    return parts.join(' ');
  }

  function dimToCss(dim) {
    if (!dim) return '';
    if (dim.mode === 'fixed') return `${dim.value}${dim.unit || 'px'}`;
    if (dim.mode === 'percent') return `${dim.value}%`;
    if (dim.mode === 'fill') return '100%';
    if (dim.mode === 'hug') return 'fit-content';
    return '';
  }

  function alignToCss(val) {
    if (val === 'start') return 'flex-start';
    if (val === 'end') return 'flex-end';
    return val || '';
  }

  /** Apply IR2 activeStates patches onto a cloned IR2 doc */
  function resolveDocWithStates(irDoc, activeStates = {}) {
    const doc = deepClone(irDoc);
    if (!Array.isArray(doc.states) || !activeStates) return doc;

    const activeList = doc.states.filter(s => Boolean(activeStates[s.id] || activeStates[s.stateKey]));
    if (activeList.length === 0) return doc;

    const patchMap = new Map();
    for (const st of activeList) {
      for (const p of st.patches || []) {
        patchMap.set(p.targetId, { ...(patchMap.get(p.targetId) || {}), ...p });
      }
    }

    function walk(node) {
      const p = patchMap.get(node.id);
      if (p) {
        if (p.visible === false) node.visible = false;
        if (p.style) {
          node.style = { ...(node.style || {}), ...p.style };
        }
        if (p.text && node.text) {
          node.text = { ...node.text, ...p.text };
        }
        if (p.layout) {
          node.layout = { ...node.layout, ...p.layout };
        }
      }
      if (node.children) node.children.forEach(walk);
    }

    walk(doc.root);
    return doc;
  }

  function buildTransitionIndex(irDoc) {
    const map = new Map();
    if (!Array.isArray(irDoc.states) || !Array.isArray(irDoc.transitions)) return map;

    const trByState = new Map(irDoc.transitions.map(t => [t.stateId, t]));
    for (const st of irDoc.states) {
      const tr = trByState.get(st.id);
      if (!tr) continue;
      const cssStr = `all ${tr.durationMs || 200}ms ${tr.easing || 'ease-in-out'}`;
      for (const p of st.patches || []) {
        map.set(p.targetId, cssStr);
      }
    }
    return map;
  }

  function computeNodeStyleMap(node, parentType, parentBox, isRoot, assets, options) {
    const styles = {};
    const classes = [];
    const { absoluteMode = false, viewportWidth = null } = options;
    const L = node.layout || {};
    const bb = L.boundingBox || { x: 0, y: 0, width: 0, height: 0 };
    const st = node.style;

    styles.boxSizing = 'border-box';
    if (node.visible === false) {
      classes.push('ir2-hidden');
    }

    // Visual styles (Vector/Text render their own fills/strokes internally; never paint CSS box fills/borders behind them)
    const isSurfaceNode = node.type !== 'Vector' && node.type !== 'Text';
    if (st) {
      if (isSurfaceNode && Array.isArray(st.fills) && st.fills.length > 0) {
        if (st.fills.length === 1 && st.fills[0].type === 'solid') {
          styles.backgroundColor = paintToCssBackground(st.fills[0], assets, false, node.layout?.boundingBox);
        } else if (st.fills.length === 1) {
          const bg = paintToCssBackground(st.fills[0], assets, false, node.layout?.boundingBox);
          if (bg) styles.background = bg;
        } else {
          const layers = [...st.fills].reverse().map(f => paintToCssBackground(f, assets, true, node.layout?.boundingBox)).filter(Boolean);
          if (layers.length) styles.background = layers.join(', ');
        }
      }

      if (isSurfaceNode && st.border) {
        if (st.border.all) {
          const b = st.border.all;
          if (b.paint?.type === 'solid') {
            const bc = normalizeColor(b.paint.color.value, b.paint.opacity ?? 1) || b.paint.color.value;
            styles.border = `${b.width}px ${b.style || 'solid'} ${bc}`;
          } else if (b.paint?.type === 'linearGradient') {
            classes.push('ir2-grad-border');
            styles['--ir2-gb-w'] = `${b.width}px`;
            styles['--ir2-gb-bg'] = paintToCssBackground(b.paint, assets, false, node.layout?.boundingBox);
          }
        } else {
          for (const side of ['top', 'right', 'bottom', 'left']) {
            const b = st.border[side];
            if (b && b.paint?.type === 'solid') {
              const bc = normalizeColor(b.paint.color.value, b.paint.opacity ?? 1) || b.paint.color.value;
              const cap = side.charAt(0).toUpperCase() + side.slice(1);
              styles[`border${cap}`] = `${b.width}px ${b.style || 'solid'} ${bc}`;
            }
          }
        }
      }

      if (isSurfaceNode && st.borderRadius) {
        const r = st.borderRadius;
        if (r.topLeft >= 9999) {
          styles.borderRadius = '9999px';
        } else {
          styles.borderRadius = `${r.topLeft}px ${r.topRight}px ${r.bottomRight}px ${r.bottomLeft}px`;
        }
      }

      if (isSurfaceNode && Array.isArray(st.shadows) && st.shadows.length > 0) {
        styles.boxShadow = st.shadows
          .map(s => `${s.type === 'inner' ? 'inset ' : ''}${s.x}px ${s.y}px ${s.blur}px ${s.spread || 0}px ${s.color.value}`)
          .join(', ');
      }

      if (Array.isArray(st.filters) && st.filters.length > 0) {
        styles.filter = filtersToCss(st.filters);
      }
      if (isSurfaceNode && Array.isArray(st.backdropFilters) && st.backdropFilters.length > 0) {
        const cssVal = filtersToCss(st.backdropFilters);
        styles.backdropFilter = cssVal;
        styles.webkitBackdropFilter = cssVal;
      }

      if (typeof st.opacity === 'number') styles.opacity = String(st.opacity);
      if (st.mixBlendMode) styles.mixBlendMode = st.mixBlendMode;
      if (isSurfaceNode && st.transform) {
        const trCss = transformToCss(st.transform);
        if (trCss) styles.transform = trCss;
      }
    }

    if (L.clipsContent) {
      styles.overflow = 'hidden';
    }
    if (node.meta?.isDecoration) {
      styles.pointerEvents = 'none';
    }

    // Layout geometry
    if (absoluteMode) {
      if (isRoot) {
        styles.position = 'relative';
        styles.width = `${viewportWidth || bb.width}px`;
        styles.height = `${bb.height}px`;
      } else {
        styles.position = 'absolute';
        styles.left = `${bb.x - parentBox.x}px`;
        styles.top = `${bb.y - parentBox.y}px`;
        if (node.type !== 'Text') {
          styles.width = `${bb.width}px`;
          styles.height = `${bb.height}px`;
        }
      }
    } else {
      // Width / Height with proper Flex parent context
      if (isRoot) {
        const targetW = viewportWidth || bb.width;
        styles.width = `${targetW}px`;
        if (L.height?.mode === 'fixed') styles.height = dimToCss(L.height);
        else if (L.minHeight) styles.minHeight = dimToCss(L.minHeight);
      } else {
        if (L.width) {
          if (L.width.mode === 'fill') {
            if (parentType === 'Row') {
              styles.flex = `${L.width.weight || 1} 1 0%`;
              styles.minWidth = '0px';
            } else if (L.margin && (L.margin.left || L.margin.right)) {
              styles.width = 'auto';
              styles.alignSelf = 'stretch';
            } else {
              styles.width = '100%';
              styles.alignSelf = 'stretch';
            }
          } else {
            const wCss = dimToCss(L.width);
            if (wCss) styles.width = wCss;
          }
        }
        if (L.height) {
          if (L.height.mode === 'fill') {
            if (parentType === 'Column') {
              styles.flex = `${L.height.weight || 1} 1 0%`;
              styles.minHeight = '0px';
            } else {
              styles.height = '100%';
            }
          } else if (L.responsive?.policy === 'proportional' && L.responsive?.aspectRatio) {
            if (L.width?.mode === 'fill' || parentType === 'Column' || parentType === 'Grid') {
              styles.aspectRatio = String(L.responsive.aspectRatio);
            } else {
              const hCss = dimToCss(L.height);
              if (hCss) styles.height = hCss;
            }
          } else {
            const hCss = dimToCss(L.height);
            if (hCss) styles.height = hCss;
          }
        }
      }

      if (L.minWidth && !styles.minWidth) styles.minWidth = dimToCss(L.minWidth);
      if (L.minHeight && !styles.minHeight) styles.minHeight = dimToCss(L.minHeight);
      if (L.maxWidth) {
        styles.maxWidth = dimToCss(L.maxWidth);
      }

      if (typeof L.flexGrow === 'number' && !styles.flex) styles.flexGrow = String(L.flexGrow);
      if (typeof L.flexShrink === 'number' && !styles.flex) {
        styles.flexShrink = parentType === 'Scroll' ? '0' : String(L.flexShrink);
      } else if (parentType === 'Scroll' && !styles.flex) {
        styles.flexShrink = '0';
      }

      if (L.padding) {
        const gradBw = st?.border?.all?.paint?.type === 'linearGradient'
          ? Math.max(0, Math.round(st.border.all.width || 0))
          : 0;
        styles.padding = `${L.padding.top + gradBw}px ${L.padding.right + gradBw}px ${L.padding.bottom + gradBw}px ${L.padding.left + gradBw}px`;
      }
      if (L.margin) {
        styles.margin = `${L.margin.top || 0}px ${L.margin.right || 0}px ${L.margin.bottom || 0}px ${L.margin.left || 0}px`;
      }

      if (node.type === 'Column' || node.type === 'Row' || node.type === 'Switch' || node.type === 'Scroll') {
        styles.display = 'flex';
        const isHoriz = node.type === 'Row' || node.type === 'Switch' || (node.type === 'Scroll' && L.scrollDirection === 'horizontal');
        styles.flexDirection = isHoriz ? 'row' : 'column';
        if (L.gap) styles.gap = `${L.gap}px`;
        if (L.justifyContent) styles.justifyContent = alignToCss(L.justifyContent);
        if (L.alignItems) styles.alignItems = alignToCss(L.alignItems);
        if (node.type === 'Switch') classes.push('ir2-clickable');
        if (node.type === 'Scroll') {
          classes.push('ir2-scroll');
          styles.overflowX = L.scrollDirection === 'horizontal' ? 'auto' : 'hidden';
          styles.overflowY = L.scrollDirection === 'horizontal' ? 'hidden' : 'auto';
        }
      } else if (node.type === 'Grid' && L.grid) {
        styles.display = 'grid';
        styles.gridTemplateColumns = L.grid.templateColumns
          .map(t => (t.endsWith('fr') ? `minmax(0, ${t})` : t))
          .join(' ');
        if (L.rowGap !== undefined) styles.rowGap = `${L.rowGap}px`;
        if (L.columnGap !== undefined) styles.columnGap = `${L.columnGap}px`;
        styles.alignItems = alignToCss(L.alignItems) || 'start';
        styles.justifyItems = L.grid.justifyItems || 'stretch';
      } else if (node.type === 'Stack') {
        styles.position = 'relative';
      }

      if (L.position === 'relative') styles.position = 'relative';
      if (L.position === 'absolute' && L.inset) {
        styles.position = 'absolute';
        if (L.inset.top !== undefined) styles.top = `${L.inset.top}px`;
        if (L.inset.right !== undefined) styles.right = `${L.inset.right}px`;
        if (L.inset.bottom !== undefined) styles.bottom = `${L.inset.bottom}px`;
        if (L.inset.left !== undefined) styles.left = `${L.inset.left}px`;
      }
      if (L.zIndex !== undefined) styles.zIndex = String(L.zIndex);
      if (L.colSpan > 1) styles.gridColumn = `span ${L.colSpan}`;
      if (L.rowSpan > 1) styles.gridRow = `span ${L.rowSpan}`;
    }

    return { styles, classes };
  }

  function buildTextCssMap(ts, overflowPolicy, assets, emitterOpts = {}) {
    const css = {};
    if (!ts) return css;
    if (Array.isArray(ts.fontFamily) && ts.fontFamily.length) {
      css.fontFamily = ts.fontFamily.join(', ');
    }
    if (ts.fontSize) css.fontSize = `${ts.fontSize}px`;
    if (ts.fontWeight) css.fontWeight = String(ts.fontWeight);
    if (ts.fontStyle) css.fontStyle = ts.fontStyle;
    if (ts.textDecoration) css.textDecoration = ts.textDecoration;
    if (ts.letterSpacing) css.letterSpacing = `${ts.letterSpacing}px`;
    if (ts.fontVariantNumeric) css.fontVariantNumeric = ts.fontVariantNumeric;
    if (ts.textAlign) css.textAlign = ts.textAlign;

    css.lineHeight = ts.lineHeight
      ? `${ts.lineHeight.value}${ts.lineHeight.unit === 'px' ? 'px' : ''}`
      : (ts.maxLines === 1 ? '1.15' : '1.25');

    if (ts.fill?.type === 'solid') {
      css.color = normalizeColor(ts.fill.color.value, ts.fill.opacity ?? 1) || ts.fill.color.value;
    } else if (ts.fill?.type === 'linearGradient') {
      css.background = paintToCssBackground(ts.fill, assets);
      css.webkitBackgroundClip = 'text';
      css.backgroundClip = 'text';
      css.color = 'transparent';
    }

    const mode = overflowPolicy?.mode || (ts.maxLines === 1 && ts.textOverflow === 'ellipsis' ? 'ellipsis' : 'wrap');
    const maxLines = overflowPolicy?.maxLines ?? ts.maxLines ?? 0;

    if (mode === 'nowrap' || (emitterOpts.scaleMode === 'proportional' && mode === 'ellipsis' && maxLines === 1)) {
      css.whiteSpace = 'nowrap';
    } else if (mode === 'ellipsis' && maxLines === 1) {
      css.whiteSpace = 'nowrap';
      css.overflow = 'hidden';
      css.textOverflow = 'ellipsis';
      css.maxWidth = '100%';
    } else if (mode === 'ellipsis' && maxLines > 1) {
      css.display = '-webkit-box';
      css.webkitBoxOrient = 'vertical';
      css.webkitLineClamp = String(maxLines);
      css.overflow = 'hidden';
      css.wordBreak = 'break-word';
    } else {
      css.whiteSpace = ts.whiteSpace || 'pre-wrap';
      css.wordBreak = ts.wordBreak || 'break-word';
    }

    return css;
  }

  function ensureBaseStyleTag(mountEl) {
    const doc = mountEl.ownerDocument;
    if (!doc) return;
    if (!doc.getElementById('ir2-emitter-base-css')) {
      const styleEl = doc.createElement('style');
      styleEl.id = 'ir2-emitter-base-css';
      styleEl.textContent = BASE_EMITTER_CSS;
      (doc.head || doc.body).appendChild(styleEl);
    }
  }

  function applyStyleObjectToElement(el, styleMap) {
    for (const [k, v] of Object.entries(styleMap)) {
      if (v === undefined || v === null || v === '') continue;
      if (k.startsWith('--')) {
        el.style.setProperty(k, String(v));
      } else {
        el.style[k] = String(v);
      }
    }
  }

  function resolveScaleConfig(rootBox, options = {}) {
    if (options.scaleMode !== 'proportional' || options.absoluteMode) return null;
    const designW = Math.max(1, rootBox.width || 1);
    const designH = Math.max(1, rootBox.height || 1);
    const targetW = Math.max(1, options.viewportWidth || designW);
    const minScale = typeof options.minScale === 'number' ? options.minScale : 0.5;
    const maxScale = typeof options.maxScale === 'number' ? options.maxScale : 2.0;
    const rawScale = targetW / designW;
    const scale = Math.max(minScale, Math.min(maxScale, Math.round(rawScale * 10000) / 10000));
    return {
      scale,
      designWidth: designW,
      designHeight: designH,
      scaledWidth: Math.round(designW * scale),
      scaledHeight: Math.round(designH * scale)
    };
  }

  /** Render IR2 document directly into a DOM container */
  function renderIR2ToDOM(irDoc, mountEl, options = {}) {
    ensureBaseStyleTag(mountEl);
    mountEl.innerHTML = '';
    mountEl.classList.toggle('show-guides', Boolean(options.showGuides));

    const resolvedDoc = resolveDocWithStates(irDoc, options.activeStates);
    const transitionIndex = buildTransitionIndex(resolvedDoc);
    const triggerStateMap = new Map();
    for (const st of resolvedDoc.states || []) {
      if (st.triggerNodeId) triggerStateMap.set(st.triggerNodeId, st);
    }

    const assets = resolvedDoc.assets || {};
    const rootBox = resolvedDoc.root.layout.boundingBox;
    const scaleCfg = resolveScaleConfig(rootBox, options);
    const renderOpts = scaleCfg ? { ...options, viewportWidth: rootBox.width } : options;

    function buildNode(node, parentType, parentBox, isRoot) {
      const el = document.createElement('div');
      el.dataset.irId = node.id;
      el.dataset.irType = node.type;
      if (isRoot) el.classList.add('ir2-root');

      const bb = node.layout?.boundingBox || { x: 0, y: 0, width: 0, height: 0 };
      const { styles, classes } = computeNodeStyleMap(node, parentType, parentBox, isRoot, assets, renderOpts);
      classes.forEach(c => el.classList.add(c));

      const trCss = transitionIndex.get(node.id);
      if (trCss) styles.transition = trCss;

      applyStyleObjectToElement(el, styles);

      const triggerState = triggerStateMap.get(node.id);
      if (triggerState) {
        el.classList.add('ir2-clickable');
        el.dataset.irTriggerState = triggerState.id;
        if (typeof options.onTriggerState === 'function') {
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            options.onTriggerState(triggerState.id);
          });
        }
      }

      if (node.type === 'Spacer') {
        return el;
      }

      if (node.type === 'Text' && node.text) {
        if (node.meta?.needsOcr && node.text.fallbackGlyphAssetId && assets[node.text.fallbackGlyphAssetId]?.content) {
          el.style.display = 'inline-flex';
          el.style.alignItems = 'center';
          el.style.justifyContent = 'center';
          el.style.overflow = 'visible';
          el.innerHTML = assets[node.text.fallbackGlyphAssetId].content;
          return el;
        }
        const ts = node.text.style;
        applyStyleObjectToElement(el, buildTextCssMap(ts, node.text.overflowPolicy, assets));
        if (Array.isArray(node.text.spans) && node.text.spans.length > 0) {
          node.text.spans.forEach(sp => {
            const spanEl = document.createElement('span');
            spanEl.textContent = sp.content;
            applyStyleObjectToElement(spanEl, buildTextCssMap({ ...ts, ...(sp.styleOverride || {}) }, { mode: 'wrap' }, assets));
            el.appendChild(spanEl);
          });
        } else {
          el.textContent = node.text.content;
        }
        return el;
      }

      if (node.type === 'Canvas') {
        el.dataset.trust = 'untrusted_visual';
        if (node.meta?.canvasHint) el.title = node.meta.canvasHint;
        const asset = node.media?.assetId ? assets[node.media.assetId] : null;
        if (asset?.content) el.innerHTML = asset.content;
        return el;
      }

      if (node.type === 'Vector' && node.media?.assetId) {
        const asset = assets[node.media.assetId];
        el.style.display = 'inline-flex';
        el.style.alignItems = 'center';
        el.style.justifyContent = 'center';
        el.style.flexShrink = '0';
        el.style.overflow = 'visible';
        if (asset?.content) el.innerHTML = asset.content;
        return el;
      }

      if (node.type === 'Image' && node.media?.assetId) {
        const asset = assets[node.media.assetId];
        if (asset?.content) {
          const img = document.createElement('img');
          img.src = asset.content;
          img.style.width = '100%';
          img.style.height = '100%';
          img.style.objectFit = node.media.objectFit || 'cover';
          img.style.display = 'block';
          el.appendChild(img);
        }
        return el;
      }

      if (node.type === 'Divider') {
        el.style.flexShrink = '0';
        return el;
      }

      if (Array.isArray(node.children)) {
        const nextParentBox = options.absoluteMode ? bb : parentBox;
        node.children.forEach(child => el.appendChild(buildNode(child, node.type, nextParentBox, false)));
      }

      return el;
    }

    const rootEl = buildNode(resolvedDoc.root, null, rootBox, true);
    if (scaleCfg) {
      const frameEl = document.createElement('div');
      frameEl.className = 'ir2-scale-frame';
      frameEl.dataset.scaleMode = 'proportional';
      frameEl.dataset.designScale = String(scaleCfg.scale);
      frameEl.style.width = `${scaleCfg.scaledWidth}px`;
      frameEl.style.height = `${scaleCfg.scaledHeight}px`;
      rootEl.style.transformOrigin = 'top left';
      rootEl.style.transform = rootEl.style.transform
        ? `${rootEl.style.transform} scale(${scaleCfg.scale})`
        : `scale(${scaleCfg.scale})`;
      frameEl.appendChild(rootEl);
      mountEl.appendChild(frameEl);
    } else {
      mountEl.appendChild(rootEl);
    }
  }

  function camelToKebab(str) {
    if (str.startsWith('--')) return str;
    if (str.startsWith('webkit')) return '-webkit-' + str.slice(6).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
    return str.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
  }

  function styleMapToInlineCss(map) {
    return Object.entries(map)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${camelToKebab(k)}:${v}`)
      .join(';');
  }

  /** Emit standalone self-contained HTML+CSS+JS document for code export & Playwright verification */
  function emitHtmlDocument(irDoc, options = {}) {
    const resolvedDoc = resolveDocWithStates(irDoc, options.activeStates);
    const transitionIndex = buildTransitionIndex(resolvedDoc);
    const triggerStateMap = new Map();
    for (const st of resolvedDoc.states || []) {
      if (st.triggerNodeId) triggerStateMap.set(st.triggerNodeId, st);
    }
    const assets = resolvedDoc.assets || {};
    const rootBox = resolvedDoc.root.layout.boundingBox;
    const scaleCfg = resolveScaleConfig(rootBox, options);
    const renderOpts = scaleCfg ? { ...options, viewportWidth: rootBox.width } : options;

    function renderNodeHtml(node, parentType, parentBox, isRoot) {
      const bb = node.layout?.boundingBox || { x: 0, y: 0, width: 0, height: 0 };
      const { styles, classes } = computeNodeStyleMap(node, parentType, parentBox, isRoot, assets, renderOpts);
      if (isRoot) classes.unshift('ir2-root');
      if (isRoot && scaleCfg) {
        styles.transformOrigin = 'top left';
        styles.transform = styles.transform ? `${styles.transform} scale(${scaleCfg.scale})` : `scale(${scaleCfg.scale})`;
      }

      const trCss = transitionIndex.get(node.id);
      if (trCss) styles.transition = trCss;

      const triggerState = triggerStateMap.get(node.id);
      if (triggerState) classes.push('ir2-clickable');

      let inner = '';
      if (node.type === 'Text' && node.text) {
        if (node.meta?.needsOcr && node.text.fallbackGlyphAssetId && assets[node.text.fallbackGlyphAssetId]?.content) {
          styles.display = 'inline-flex';
          styles.alignItems = 'center';
          styles.justifyContent = 'center';
          styles.overflow = 'visible';
          inner = assets[node.text.fallbackGlyphAssetId].content;
        } else {
          const ts = node.text.style;
          Object.assign(styles, buildTextCssMap(ts, node.text.overflowPolicy, assets, renderOpts));
          if (options.absoluteMode && !String(node.text.content || '').includes('\n')) {
            styles.whiteSpace = 'nowrap';
          }
          if (Array.isArray(node.text.spans) && node.text.spans.length > 0) {
            inner = node.text.spans.map(sp => {
              const sCss = styleMapToInlineCss(buildTextCssMap({ ...ts, ...(sp.styleOverride || {}) }, { mode: 'wrap' }, assets));
              return `<span style="${escapeXml(sCss)}">${escapeXml(sp.content)}</span>`;
            }).join('');
          } else {
            inner = escapeXml(node.text.content);
          }
        }
      } else if (node.type === 'Canvas') {
        styles.display = 'inline-flex';
        styles.alignItems = 'center';
        styles.justifyContent = 'center';
        styles.flexShrink = '0';
        inner = (node.media?.assetId && assets[node.media.assetId]?.content) || '';
      } else if (node.type === 'Vector' && node.media?.assetId) {
        styles.display = 'inline-flex';
        styles.alignItems = 'center';
        styles.justifyContent = 'center';
        styles.flexShrink = '0';
        styles.overflow = 'visible';
        inner = assets[node.media.assetId]?.content || '';
      } else if (node.type === 'Image' && node.media?.assetId) {
        const content = assets[node.media.assetId]?.content || '';
        if (content) {
          inner = `<img src="${escapeXml(content)}" style="width:100%;height:100%;object-fit:${escapeXml(node.media.objectFit || 'cover')};display:block;" alt="" />`;
        }
      } else if (node.type === 'Divider') {
        styles.flexShrink = '0';
      } else if (node.type !== 'Spacer' && Array.isArray(node.children)) {
        const nextParentBox = options.absoluteMode ? bb : parentBox;
        inner = node.children.map(ch => renderNodeHtml(ch, node.type, nextParentBox, false)).join('');
      }

      const clsAttr = classes.length ? ` class="${classes.join(' ')}"` : '';
      const trigAttr = triggerState ? ` data-ir-trigger-state="${escapeXml(triggerState.id)}"` : '';
      const trustAttr = node.type === 'Canvas' ? ' data-trust="untrusted_visual"' : '';
      const styleStr = styleMapToInlineCss(styles);

      return `<div data-ir-id="${escapeXml(node.id)}" data-ir-type="${escapeXml(node.type)}"${clsAttr}${trigAttr}${trustAttr} style="${escapeXml(styleStr)}">${inner}</div>`;
    }

    const rawRootHtml = renderNodeHtml(resolvedDoc.root, null, rootBox, true);
    const bodyHtml = scaleCfg
      ? `<div class="ir2-scale-frame" data-scale-mode="proportional" data-design-scale="${scaleCfg.scale}" style="width:${scaleCfg.scaledWidth}px;height:${scaleCfg.scaledHeight}px">${rawRootHtml}</div>`
      : rawRootHtml;
    const statesJson = JSON.stringify(resolvedDoc.states || []);
    const transitionsJson = JSON.stringify(resolvedDoc.transitions || []);

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>IR2 Rendered Output</title>
  <style>
    html, body { margin: 0; padding: 0; background: ${options.background || 'transparent'}; font-family: "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    ${BASE_EMITTER_CSS}
  </style>
</head>
<body>
  ${bodyHtml}
  <script>
    (function(){
      var states = ${statesJson};
      var transitions = ${transitionsJson};
      var active = {};
      var origStyles = {};
      function applyState(stateObj, isActive) {
        (stateObj.patches || []).forEach(function(p) {
          var el = document.querySelector('[data-ir-id="' + p.targetId + '"]');
          if (!el) return;
          if (!origStyles[p.targetId]) {
            origStyles[p.targetId] = {
              display: el.style.display,
              backgroundColor: el.style.backgroundColor,
              transform: el.style.transform,
              hidden: el.classList.contains('ir2-hidden')
            };
          }
          if (isActive) {
            if (p.visible === false) el.classList.add('ir2-hidden');
            if (p.style && p.style.fills && p.style.fills[0] && p.style.fills[0].color) {
              el.style.backgroundColor = p.style.fills[0].color.value;
            }
            if (p.style && p.style.transform && p.style.transform.translate) {
              el.style.transform = 'translate(' + (p.style.transform.translate.x || 0) + 'px,' + (p.style.transform.translate.y || 0) + 'px)';
            }
            if (p.style && p.style.transform && p.style.transform.rotate) {
              el.style.transform = 'rotate(' + (p.style.transform.rotate.z || 0) + 'deg)';
            }
          } else {
            var o = origStyles[p.targetId];
            if (!o.hidden) el.classList.remove('ir2-hidden');
            el.style.backgroundColor = o.backgroundColor;
            el.style.transform = o.transform;
          }
        });
      }
      states.forEach(function(st) {
        if (!st.triggerNodeId) return;
        var trig = document.querySelector('[data-ir-id="' + st.triggerNodeId + '"]');
        if (!trig) return;
        trig.addEventListener('click', function(e) {
          e.stopPropagation();
          active[st.id] = !active[st.id];
          applyState(st, active[st.id]);
        });
      });
      window.__IR2_SET_STATE__ = function(stateId, val) {
        var st = states.find(function(s){ return s.id === stateId || s.stateKey === stateId; });
        if (st) { active[st.id] = Boolean(val); applyState(st, active[st.id]); }
      };
      window.__IR2_GET_STATES__ = function() { return states; };
      window.__IR2_GET_TRANSITIONS__ = function() { return transitions; };
    })();
  </script>
</body>
</html>`;
  }

  return {
    renderIR2ToDOM,
    emitHtmlDocument,
    resolveDocWithStates
  };
});
