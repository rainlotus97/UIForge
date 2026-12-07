(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const utils = isNode ? require('./utils') : root.IR2.Utils;
  const styleParser = isNode ? require('./style-parser') : root.IR2.StyleParser;
  const api = factory(utils, styleParser);
  if (isNode) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.L1Extractor = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils, StyleParser) {
  const { round, boxesMatch, boxesOverlap, unionBox, shortHash, namespaceSvgIds } = Utils;
  const { resolveFillPaint, parseCornerRadius, parseCssFilterString, extractFullStyle, queryDefByUrl, parseSvgFilterDef, applyOpacityToPaint } = StyleParser;

  const IGNORE_TAGS = new Set([
    'defs', 'clippath', 'mask', 'pattern', 'symbol', 'style',
    'title', 'desc', 'metadata', 'lineargradient', 'radialgradient', 'filter'
  ]);

  const ICON_NAME_RE = /^(ic|icon|logo|arrow|chevron|close|badge_icon|glyph)/i;
  const INTERACTIVE_OR_CONTAINER_RE = /^(switch|toggle|btn|button|badge|pill|card|section|trigger|profile|header|row|col|grid)/i;

  function estimateOutlinedFontSize(box, d) {
    const mCount = (d.match(/[Mm]/g) || []).length;
    const estChars = Math.max(1, box.width / Math.max(1, box.height * 0.72));
    const strokesPerChar = mCount / estChars;
    // CJK glyphs have significantly more subpaths per character than Latin/digits
    const inkRatio = strokesPerChar >= 2.2 ? 0.86 : 0.74;
    const rawSize = box.height / inkRatio;
    const scale = [10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28, 32, 36];
    let best = scale[0];
    let bestDiff = Infinity;
    for (const s of scale) {
      const diff = Math.abs(s - rawSize);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = s;
      }
    }
    return best;
  }

  function unionRawBox(boxes) {
    if (!boxes || boxes.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
    const minX = Math.min(...boxes.map(b => b.x));
    const minY = Math.min(...boxes.map(b => b.y));
    const maxX = Math.max(...boxes.map(b => b.x + b.width));
    const maxY = Math.max(...boxes.map(b => b.y + b.height));
    return {
      x: round(minX, 2),
      y: round(minY, 2),
      width: round(maxX - minX, 2),
      height: round(maxY - minY, 2)
    };
  }
  function getSubpathBounds(sub) {
    if (!sub || !sub.startsWith('M')) return null;
    if (/[mlhvcsqta]/.test(sub)) return null;
    const tokens = sub.match(/[MLHVCSQTAZ]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
    if (!tokens || tokens.length < 4) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let pts = 0;
    const record = (x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      pts++;
    };
    let i = 0;
    let cmd = '';
    while (i < tokens.length) {
      if (/^[MLHVCSQTAZ]$/.test(tokens[i])) {
        cmd = tokens[i++];
        if (cmd === 'Z') continue;
      }
      if (cmd === 'H' && i < tokens.length) {
        const x = parseFloat(tokens[i++]);
        if (Number.isFinite(x)) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          pts++;
        }
      } else if (cmd === 'V' && i < tokens.length) {
        const y = parseFloat(tokens[i++]);
        if (Number.isFinite(y)) {
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          pts++;
        }
      } else if (cmd === 'A' && i + 6 < tokens.length) {
        i += 5;
        record(parseFloat(tokens[i++]), parseFloat(tokens[i++]));
      } else if (i + 1 < tokens.length) {
        record(parseFloat(tokens[i++]), parseFloat(tokens[i++]));
      } else {
        break;
      }
    }
    if (pts < 4 || !Number.isFinite(minX) || !Number.isFinite(minY)) return null;
    return { minX, minY, maxX, maxY };
  }

  function detectEvenOddBorderRing(el, cs, box, fillPaint) {
    if (!fillPaint) return null;
    if (el.tagName.toLowerCase() !== 'path') return null;
    if (box.width <= 24 && box.height <= 20) return null;
    const fillRule = (el.getAttribute('fill-rule') || (cs && cs.fillRule) || '').toLowerCase();
    if (fillRule !== 'evenodd') return null;

    const d = (el.getAttribute('d') || '').trim();
    if (!d) return null;
    const subpaths = d.split(/(?=[Mm])/).map(s => s.trim()).filter(Boolean);
    if (subpaths.length !== 2) return null;
    if (!subpaths[0].startsWith('M') || !subpaths[1].startsWith('M')) return null;

    const b0 = getSubpathBounds(subpaths[0]);
    const b1 = getSubpathBounds(subpaths[1]);
    if (!b0 || !b1) return null;

    const area0 = (b0.maxX - b0.minX) * (b0.maxY - b0.minY);
    const area1 = (b1.maxX - b1.minX) * (b1.maxY - b1.minY);
    const outer = area0 >= area1 ? b0 : b1;
    const inner = area0 >= area1 ? b1 : b0;

    const inL = inner.minX - outer.minX;
    const inT = inner.minY - outer.minY;
    const inR = outer.maxX - inner.maxX;
    const inB = outer.maxY - inner.maxY;
    const minIn = Math.min(inL, inT, inR, inB);
    const maxIn = Math.max(inL, inT, inR, inB);
    if (minIn < 0.5 || maxIn > 8 || (maxIn - minIn) > 3) return null;

    return {
      width: round((inL + inT + inR + inB) / 4, 2),
      style: 'solid',
      paint: fillPaint
    };
  }

  function isOutlinedTextPath(d, box) {
    if (!d || box.height < 7 || box.height > 54) return false;
    const mCount = (d.match(/[Mm]/g) || []).length;
    const hasQ = /[Qq]/.test(d);
    const aspect = box.width / Math.max(1, box.height);
    return mCount >= 3 && (hasQ || aspect >= 1.6);
  }

  function expandUseElements(rootSvg) {
    const doc = rootSvg.ownerDocument;
    const uses = Array.from(rootSvg.querySelectorAll('use'));
    for (const useEl of uses) {
      const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href');
      if (!href || !href.startsWith('#')) continue;
      let target = null;
      try {
        target = rootSvg.querySelector(href);
      } catch (_) { }
      if (!target) continue;

      const g = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
      const x = parseFloat(useEl.getAttribute('x') || '0');
      const y = parseFloat(useEl.getAttribute('y') || '0');
      const extraTr = useEl.getAttribute('transform') || '';
      const combinedTr = [x || y ? `translate(${x}, ${y})` : '', extraTr].filter(Boolean).join(' ');
      if (combinedTr) g.setAttribute('transform', combinedTr);

      const clone = target.cloneNode(true);
      clone.removeAttribute('id');
      g.appendChild(clone);
      useEl.parentNode.replaceChild(g, useEl);
    }
  }

  function serializeSvgFragment(el, rootSvg, inheritedOpacity = 1) {
    const clone = el.cloneNode(true);
    clone.removeAttribute('clip-path');
    clone.querySelectorAll('[clip-path]').forEach(c => c.removeAttribute('clip-path'));
    if (inheritedOpacity < 0.995) {
      const ownOp = parseFloat(clone.getAttribute('opacity') ?? '1');
      const nextOp = (Number.isFinite(ownOp) ? ownOp : 1) * inheritedOpacity;
      if (nextOp < 0.995) {
        clone.setAttribute('opacity', String(round(nextOp, 3)));
      }
    }
    try {
      if (typeof rootSvg.getScreenCTM === 'function' && typeof el.getScreenCTM === 'function') {
        const rootCtm = rootSvg.getScreenCTM();
        const elCtm = el.getScreenCTM();
        if (rootCtm && elCtm) {
          const m = rootCtm.inverse().multiply(elCtm);
          clone.setAttribute('transform', `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`);
        }
      }
    } catch (_) { }
    const Serializer = typeof XMLSerializer !== 'undefined'
      ? XMLSerializer
      : rootSvg.ownerDocument.defaultView?.XMLSerializer;
    return Serializer ? new Serializer().serializeToString(clone) : clone.outerHTML || '';
  }

  function wrapStandaloneSvg(innerXml, box, rootSvg, assetIdHint) {
    const refIds = new Set();
    const urlRegex = /url\(["']?#([^"')]+)["']?\)/g;
    let m;
    while ((m = urlRegex.exec(innerXml)) !== null) refIds.add(m[1]);

    const Serializer = typeof XMLSerializer !== 'undefined'
      ? XMLSerializer
      : rootSvg?.ownerDocument?.defaultView?.XMLSerializer;

    let defsXml = '';
    if (refIds.size > 0 && rootSvg) {
      const pieces = [];
      for (const id of refIds) {
        try {
          const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
          const defEl = rootSvg.querySelector('#' + esc) || rootSvg.querySelector(`[id="${esc}"]`);
          if (defEl && defEl.tagName.toLowerCase() !== 'clippath') {
            pieces.push(Serializer ? new Serializer().serializeToString(defEl) : defEl.outerHTML || '');
          }
        } catch (_) { }
      }
      if (pieces.length > 0) defsXml = `<defs>${pieces.join('')}</defs>`;
    }

    const w = Math.max(0.5, round(box.width, 2));
    const h = Math.max(0.5, round(box.height, 2));
    const vx = round(box.x, 2);
    const vy = round(box.y, 2);
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" overflow="visible" preserveAspectRatio="xMidYMid meet" viewBox="${vx} ${vy} ${w} ${h}">${defsXml}${innerXml}</svg>`;
    const nsPrefix = assetIdHint || `svg_${shortHash(rawSvg)}`;
    return namespaceSvgIds(rawSvg, nsPrefix);
  }

  function registerSvgAsset(assets, innerXml, box, rootSvg) {
    const rawKey = `${round(box.x, 2)}:${round(box.y, 2)}:${round(box.width, 2)}:${round(box.height, 2)}:${innerXml}`;
    const assetId = `svg_${shortHash(rawKey)}`;
    if (!assets[assetId]) {
      const namespacedSvg = wrapStandaloneSvg(innerXml, box, rootSvg, assetId);
      assets[assetId] = {
        id: assetId,
        kind: 'svg',
        content: namespacedSvg,
        intrinsicSize: { width: Math.max(1, round(box.width, 2)), height: Math.max(1, round(box.height, 2)) }
      };
    }
    return assetId;
  }

  function getComputedStyleSafe(el) {
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      return window.getComputedStyle(el);
    }
    const view = el.ownerDocument?.defaultView;
    if (view && typeof view.getComputedStyle === 'function') {
      return view.getComputedStyle(el);
    }
    return {};
  }

  function extractTextWithTspans(el, cs, rootSvg, assets, inheritedCtx) {
    const tspans = Array.from(el.children).filter(c => c.tagName && c.tagName.toLowerCase() === 'tspan');
    const baseFill = resolveFillPaint(el, cs, rootSvg, assets) || { type: 'solid', color: { value: '#FFFFFF' } };
    const baseFontSize = round(parseFloat(el.getAttribute('font-size') || cs.fontSize || '14'));
    const fwRaw = el.getAttribute('font-weight') || cs.fontWeight || '400';
    const baseFw = Number.isFinite(parseInt(fwRaw, 10)) ? parseInt(fwRaw, 10) : (fwRaw === 'bold' ? 700 : 400);
    const baseFontFamily = (el.getAttribute('font-family') || cs.fontFamily || '')
      ? (el.getAttribute('font-family') || cs.fontFamily).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
      : undefined;

    if (tspans.length === 0) {
      const content = (el.textContent || '').trim();
      if (!content) return null;
      const isNumeric = /^[\d:.,°%\s+-]+$/.test(content);
      return {
        content,
        style: {
          ...(baseFontFamily && baseFontFamily.length ? { fontFamily: baseFontFamily } : {}),
          fontSize: baseFontSize,
          fontWeight: baseFw,
          fontVariantNumeric: isNumeric ? 'tabular-nums' : 'normal',
          fill: baseFill
        }
      };
    }

    const spans = [];
    let prevY = el.getAttribute('y') ? parseFloat(el.getAttribute('y')) : null;
    let combinedContent = '';

    for (let idx = 0; idx < tspans.length; idx++) {
      const ts = tspans[idx];
      const tsCs = getComputedStyleSafe(ts);
      let partText = ts.textContent || '';
      if (!partText) continue;

      const tsY = ts.getAttribute('y') !== null ? parseFloat(ts.getAttribute('y')) : null;
      const tsDy = ts.getAttribute('dy') !== null ? parseFloat(ts.getAttribute('dy')) : 0;
      const needsNewline = idx > 0 && ((tsY !== null && prevY !== null && tsY > prevY + 2) || tsDy > 2);
      if (tsY !== null) prevY = tsY;
      if (needsNewline) {
        partText = '\n' + partText;
      }

      const styleOverride = {};
      const tsFill = ts.getAttribute('fill') ? resolveFillPaint(ts, tsCs, rootSvg, assets) : null;
      if (tsFill) styleOverride.fill = tsFill;

      const tsFs = ts.getAttribute('font-size');
      if (tsFs) styleOverride.fontSize = round(parseFloat(tsFs));

      const tsFw = ts.getAttribute('font-weight');
      if (tsFw) {
        const fw = parseInt(tsFw, 10);
        styleOverride.fontWeight = Number.isFinite(fw) ? fw : (tsFw === 'bold' ? 700 : 400);
      }

      const tsFontStyle = ts.getAttribute('font-style') || tsCs.fontStyle;
      if (tsFontStyle && tsFontStyle !== 'normal') styleOverride.fontStyle = tsFontStyle;

      const tsDeco = ts.getAttribute('text-decoration') || tsCs.textDecoration;
      if (tsDeco && tsDeco !== 'none') styleOverride.textDecoration = tsDeco;

      spans.push({
        content: partText,
        ...(Object.keys(styleOverride).length > 0 ? { styleOverride } : {})
      });
      combinedContent += partText;
    }

    const trimmed = combinedContent.trim();
    if (!trimmed) return null;

    return {
      content: trimmed,
      spans: spans.length > 1 || spans.some(s => s.styleOverride) ? spans : undefined,
      style: {
        ...(baseFontFamily && baseFontFamily.length ? { fontFamily: baseFontFamily } : {}),
        fontSize: baseFontSize,
        fontWeight: baseFw,
        fontVariantNumeric: /^[\d:.,°%\s+-]+$/.test(trimmed) ? 'tabular-nums' : 'normal',
        fill: baseFill
      }
    };
  }

  function isCompactVectorGroup(el, box, layerName, getBoxFn) {
    if (box.width <= 0 || box.height <= 0 || box.width > 64 || box.height > 64) return false;
    if (layerName && INTERACTIVE_OR_CONTAINER_RE.test(layerName)) return false;
    if (layerName && ICON_NAME_RE.test(layerName)) return true;
    if (el.getAttribute('clip-path')) return true;

    const descendants = Array.from(el.querySelectorAll('*'));
    const hasText = descendants.some(d => d.tagName.toLowerCase() === 'text' || d.tagName.toLowerCase() === 'foreignobject');
    if (hasText) return false;

    for (const d of descendants) {
      const dt = d.tagName.toLowerCase();
      if (dt === 'rect') {
        const rb = getBoxFn ? getBoxFn(d) : { width: parseFloat(d.getAttribute('width') || '0'), height: parseFloat(d.getAttribute('height') || '0') };
        if (rb.width >= 24 && rb.height >= 16) return false;
      }
      if (dt === 'path') {
        const pb = getBoxFn ? getBoxFn(d) : box;
        if (isOutlinedTextPath(d.getAttribute('d') || '', pb)) return false;
      }
    }

    const primitives = descendants.filter(d => !IGNORE_TAGS.has(d.tagName.toLowerCase()) && d.tagName.toLowerCase() !== 'g');
    const nonRectCount = primitives.filter(d => d.tagName.toLowerCase() !== 'rect').length;
    return primitives.length >= 1 && nonRectCount >= 1;
  }

  /** Stage 1: Extract lossless L1 Scene Graph */
  function extractL1Scene(rootSvg) {
    expandUseElements(rootSvg);

    const rootRect = rootSvg.getBoundingClientRect();
    const viewport = {
      x: 0,
      y: 0,
      width: round(rootRect.width || parseFloat(rootSvg.getAttribute('width') || '375')),
      height: round(rootRect.height || parseFloat(rootSvg.getAttribute('height') || '300'))
    };

    const assets = {};
    const flatItems = [];
    const borderShells = [];
    const backdropEffects = [];
    const clipHints = [];
    const rawRegistry = {};

    let textIdx = 1, iconIdx = 1, imgIdx = 1, boxIdx = 1, divIdx = 1;

    function getBBoxTransformed(el) {
      if (typeof el.getBBox !== 'function' || typeof rootSvg.getScreenCTM !== 'function' || typeof el.getScreenCTM !== 'function') {
        return null;
      }
      try {
        const bbox = el.getBBox();
        const rootCtm = rootSvg.getScreenCTM();
        const elCtm = el.getScreenCTM();
        if (!bbox || !rootCtm || !elCtm || (bbox.width === 0 && bbox.height === 0)) return null;
        const m = rootCtm.inverse().multiply(elCtm);
        const pts = [
          { x: bbox.x, y: bbox.y },
          { x: bbox.x + bbox.width, y: bbox.y },
          { x: bbox.x, y: bbox.y + bbox.height },
          { x: bbox.x + bbox.width, y: bbox.y + bbox.height }
        ].map(p => ({
          x: m.a * p.x + m.c * p.y + m.e,
          y: m.b * p.x + m.d * p.y + m.f
        }));
        const minX = Math.min(...pts.map(p => p.x));
        const minY = Math.min(...pts.map(p => p.y));
        const maxX = Math.max(...pts.map(p => p.x));
        const maxY = Math.max(...pts.map(p => p.y));
        return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      } catch (_) {
        return null;
      }
    }

    const SHAPE_TAGS = new Set(['rect', 'path', 'circle', 'ellipse', 'line', 'polygon', 'polyline']);

    function hasSvgFilterInChain(el) {
      let cur = el;
      while (cur && cur !== rootSvg) {
        if (cur.getAttribute && cur.getAttribute('filter')) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    function getBox(el) {
      const t = el.tagName ? el.tagName.toLowerCase() : '';
      if (SHAPE_TAGS.has(t) && hasSvgFilterInChain(el)) {
        const gb = getBBoxTransformed(el);
        if (gb) {
          return { x: round(gb.x), y: round(gb.y), width: round(gb.width), height: round(gb.height) };
        }
      }
      const r = el.getBoundingClientRect();
      return {
        x: round(r.left - rootRect.left),
        y: round(r.top - rootRect.top),
        width: round(r.width),
        height: round(r.height)
      };
    }

    function getRawBox(el) {
      const t = el.tagName ? el.tagName.toLowerCase() : '';
      if (SHAPE_TAGS.has(t) && hasSvgFilterInChain(el)) {
        const gb = getBBoxTransformed(el);
        if (gb) {
          return { x: round(gb.x, 2), y: round(gb.y, 2), width: round(gb.width, 2), height: round(gb.height, 2) };
        }
      }
      const r = el.getBoundingClientRect();
      return {
        x: round(r.left - rootRect.left, 2),
        y: round(r.top - rootRect.top, 2),
        width: round(r.width, 2),
        height: round(r.height, 2)
      };
    }

    function recordRaw(id, el, box, extra) {
      rawRegistry[id] = {
        id,
        tag: el.tagName.toLowerCase(),
        originalLayerName: el.getAttribute('id') || el.getAttribute('data-name') || undefined,
        boundingBox: box,
        ...extra
      };
    }

    function walk(el, inheritedCtx) {
      const tag = el.tagName.toLowerCase();
      if (IGNORE_TAGS.has(tag)) return;

      if (tag === 'foreignobject') {
        const html = el.innerHTML || '';
        const m = html.match(/backdrop-filter:\s*([^;"']+)/i);
        if (m) {
          const parsed = parseCssFilterString(m[1]);
          if (parsed.length > 0) {
            const box = getBox(el);
            const rawId = `#blur_${backdropEffects.length + 1}`;
            backdropEffects.push({ rawId, box, backdropFilters: parsed });
            recordRaw(rawId, el, box, { backdropFilters: parsed });
          }
        }
        return;
      }

      const cs = getComputedStyleSafe(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return;

      const box = getBox(el);
      const rawBox = getRawBox(el);
      const layerName = el.getAttribute('id') || el.getAttribute('data-name') || undefined;

      // 1. <g> container: check single outlined text <path> BEFORE compact vector group
      if (tag === 'g' || tag === 'svg') {
        if (tag === 'g' && !el.getAttribute('clip-path') && el.children.length === 1 && el.children[0].tagName.toLowerCase() === 'path') {
          const p = el.children[0];
          const pCs = getComputedStyleSafe(p);
          const pBox = getBox(p);
          const pRawBox = getRawBox(p);
          const d = p.getAttribute('d') || '';
          if (isOutlinedTextPath(d, pBox)) {
            const id = `T${textIdx++}`;
            const pOwnOp = parseFloat(p.getAttribute('opacity') ?? pCs.opacity ?? '1');
            const pEffOp = (Number.isFinite(pOwnOp) ? pOwnOp : 1) * inheritedCtx.opacity;
            let fill = resolveFillPaint(p, pCs, rootSvg, assets, pBox) || { type: 'solid', color: { value: '#FFFFFF' } };
            if (pEffOp < 0.995) {
              fill = applyOpacityToPaint(fill, pEffOp) || fill;
            }
            const estFs = estimateOutlinedFontSize(pBox, d);
            const glyphXml = serializeSvgFragment(p, rootSvg, inheritedCtx.opacity);
            const glyphAssetId = registerSvgAsset(assets, glyphXml, pRawBox, rootSvg);
            recordRaw(id, p, pBox, { kind: 'outlined_text' });
            flatItems.push({
              id,
              name: layerName,
              type: 'Text',
              needsOcr: true,
              boundingBox: pBox,
              text: {
                content: `[待回填文本 ${id}]`,
                fallbackGlyphAssetId: glyphAssetId,
                ocrConfidence: 0,
                style: {
                  fontSize: estFs,
                  fontWeight: estFs >= 17 ? 600 : 400,
                  lineHeight: { value: round(estFs * 1.3, 1), unit: 'px' },
                  fill
                }
              },
              _rawIds: [id],
              _groupId: inheritedCtx.groupId || layerName,
              unparsedEffects: []
            });
            return;
          }
        }

        if (tag === 'g' && isCompactVectorGroup(el, box, layerName, getBox)) {
          const id = `icon_${iconIdx++}`;
          const xml = serializeSvgFragment(el, rootSvg, inheritedCtx.opacity);
          recordRaw(id, el, box, { kind: 'vector_group', groupId: inheritedCtx.groupId });
          flatItems.push({
            id,
            name: layerName,
            type: 'Vector',
            boundingBox: box,
            _rawBox: rawBox,
            _xmlParts: [xml],
            _rawIds: [id],
            _groupId: inheritedCtx.groupId || layerName,
            unparsedEffects: []
          });
          return;
        }

        // Compute inherited context for children
        const ownOp = parseFloat(el.getAttribute('opacity') ?? cs.opacity ?? '1');
        const nextOpacity = inheritedCtx.opacity * (Number.isFinite(ownOp) ? ownOp : 1);
        const ownBlend = (cs.mixBlendMode || el.getAttribute('mix-blend-mode') || 'normal').toLowerCase();
        const nextBlend = ownBlend !== 'normal' ? ownBlend : inheritedCtx.mixBlendMode;

        let nextShadows = inheritedCtx.shadows;
        let nextFilters = inheritedCtx.filters;
        const rawFilter = el.getAttribute('filter') || cs.filter || '';
        if (rawFilter && rawFilter !== 'none') {
          const filterDef = queryDefByUrl(rootSvg, rawFilter);
          if (filterDef && filterDef.tagName.toLowerCase() === 'filter') {
            const parsed = parseSvgFilterDef(filterDef);
            if (parsed.shadows.length) nextShadows = [...(nextShadows || []), ...parsed.shadows];
            if (parsed.filters.length) nextFilters = [...(nextFilters || []), ...parsed.filters];
          }
        }

        const clipAttr = el.getAttribute('clip-path');
        if (clipAttr && box.width > 0 && box.height > 0) {
          clipHints.push({ box, layerName, clipAttr });
        }

        const nextCtx = {
          opacity: nextOpacity,
          mixBlendMode: nextBlend,
          shadows: nextShadows,
          filters: nextFilters,
          groupId: layerName || inheritedCtx.groupId,
          groupName: layerName || inheritedCtx.groupName
        };
        Array.from(el.children).forEach(child => walk(child, nextCtx));
        return;
      }

      if (box.width < 0.5 && box.height < 0.5) return;

      // 2. Standard <text> (supports <tspan>)
      if (tag === 'text') {
        const textData = extractTextWithTspans(el, cs, rootSvg, assets, inheritedCtx);
        if (!textData) return;
        const ownOp = parseFloat(el.getAttribute('opacity') ?? cs.opacity ?? '1');
        const effOp = (Number.isFinite(ownOp) ? ownOp : 1) * inheritedCtx.opacity;
        if (effOp < 0.995) {
          if (textData.style?.fill) {
            textData.style.fill = applyOpacityToPaint(textData.style.fill, effOp) || textData.style.fill;
          }
          if (Array.isArray(textData.spans)) {
            textData.spans.forEach(sp => {
              if (sp.styleOverride?.fill) {
                sp.styleOverride.fill = applyOpacityToPaint(sp.styleOverride.fill, effOp) || sp.styleOverride.fill;
              }
            });
          }
        }
        const id = `T${textIdx++}`;
        recordRaw(id, el, box, { kind: 'native_text', content: textData.content, groupId: inheritedCtx.groupId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Text',
          needsOcr: false,
          boundingBox: box,
          text: textData,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects: []
        });
        return;
      }

      // 3. Bitmap <image>
      if (tag === 'image') {
        const href = el.getAttribute('href') || el.getAttribute('xlink:href') || '';
        const id = `img_${imgIdx++}`;
        const assetId = `img_${shortHash(href.slice(0, 200) + href.length)}`;
        if (!assets[assetId]) {
          assets[assetId] = {
            id: assetId,
            kind: href.includes('image/webp') ? 'webp' : href.includes('image/jpeg') ? 'jpg' : 'png',
            content: href,
            intrinsicSize: { width: box.width, height: box.height }
          };
        }
        const { style, unparsedEffects } = extractFullStyle(el, cs, rootSvg, assets, { ...inheritedCtx, targetBox: box, bakeOpacity: false });
        recordRaw(id, el, box, { kind: 'image', assetId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Image',
          boundingBox: box,
          style,
          media: { assetId, objectFit: 'cover' },
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      const { style, unparsedEffects } = extractFullStyle(el, cs, rootSvg, assets, { ...inheritedCtx, targetBox: box });
      const hasFill = Boolean(style && style.fills && style.fills.length > 0);
      const hasBorder = Boolean(style && style.border);

      // 4. <line> or thin stroke-only <path>/<rect> -> Divider
      if (
        tag === 'line' ||
        (box.height <= 3 && box.width >= 24) ||
        (box.width <= 3 && box.height >= 24)
      ) {
        const id = `divider_${divIdx++}`;
        const fill = hasFill ? style.fills : (hasBorder ? [style.border.all.paint] : []);
        const normBox = {
          x: box.x,
          y: box.y,
          width: Math.max(1, box.width),
          height: Math.max(1, box.height)
        };
        recordRaw(id, el, normBox, { kind: 'divider' });
        flatItems.push({
          id,
          name: layerName,
          type: 'Divider',
          boundingBox: normBox,
          style: fill.length ? { fills: fill } : undefined,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      // 5. Empty stroke shell (border only, large size) -> merge into matching Box
      if (!hasFill && hasBorder && (box.width > 24 || box.height > 20)) {
        const rawId = `#stroke_${borderShells.length + 1}`;
        const cr = parseCornerRadius(el, box);
        borderShells.push({ rawId, box, border: style.border, borderRadius: cr, name: layerName });
        recordRaw(rawId, el, box, { kind: 'border_shell' });
        return;
      }

      // 6. <circle> / <ellipse> -> Box with full borderRadius + aspectRatio (unless tiny decorative dot < 8px without name)
      if (tag === 'circle' || tag === 'ellipse') {
        if (hasFill || hasBorder) {
          const id = `circle_${boxIdx++}`;
          recordRaw(id, el, box, { kind: 'circle_box', groupId: inheritedCtx.groupId });
          flatItems.push({
            id,
            name: layerName,
            type: 'Box',
            boundingBox: box,
            aspectRatio: box.height > 0 ? round(box.width / box.height, 3) : 1,
            style,
            _rawIds: [id],
            _groupId: inheritedCtx.groupId,
            unparsedEffects
          });
          return;
        }
      }

      // 7. <rect> -> Box
      if (tag === 'rect') {
        if (!hasFill && !hasBorder) return;
        const id = `box_${boxIdx++}`;
        recordRaw(id, el, box, { kind: 'rect_box', groupId: inheritedCtx.groupId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Box',
          boundingBox: box,
          style,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      // 7.5. Evenodd concentric hollow ring <path> -> merge as Box border shell
      if (tag === 'path' && hasFill && !hasBorder) {
        const ringSide = detectEvenOddBorderRing(el, cs, box, style.fills[0]);
        if (ringSide) {
          const rawId = `#stroke_${borderShells.length + 1}`;
          const cr = parseCornerRadius(el, box);
          borderShells.push({
            rawId,
            box,
            border: { align: 'inside', all: ringSide },
            borderRadius: cr,
            name: layerName
          });
          recordRaw(rawId, el, box, { kind: 'border_shell' });
          return;
        }
      }

      // 8. Large filled <path> -> Box card
      const d = el.getAttribute('d') || '';
      if (tag === 'path' && box.width > 96 && box.height > 48 && hasFill) {
        const id = `card_${boxIdx++}`;
        recordRaw(id, el, box, { kind: 'path_card', groupId: inheritedCtx.groupId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Box',
          boundingBox: box,
          style,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      // 9. Standalone outlined text <path>
      if (tag === 'path' && isOutlinedTextPath(d, box)) {
        const id = `T${textIdx++}`;
        const fill = (style && style.fills && style.fills[0]) || { type: 'solid', color: { value: '#FFFFFF' } };
        const estFs = estimateOutlinedFontSize(box, d);
        const glyphXml = serializeSvgFragment(el, rootSvg, inheritedCtx.opacity);
        const glyphAssetId = registerSvgAsset(assets, glyphXml, rawBox, rootSvg);
        recordRaw(id, el, box, { kind: 'outlined_text', groupId: inheritedCtx.groupId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Text',
          needsOcr: true,
          boundingBox: box,
          text: {
            content: `[待回填文本 ${id}]`,
            fallbackGlyphAssetId: glyphAssetId,
            ocrConfidence: 0,
            style: {
              fontSize: estFs,
              fontWeight: estFs >= 17 ? 600 : 400,
              lineHeight: { value: round(estFs * 1.3, 1), unit: 'px' },
              fill
            }
          },
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      // 10. Remaining vector primitives -> Vector fragment
      const id = `icon_${iconIdx++}`;
      recordRaw(id, el, box, { kind: 'vector_fragment', groupId: inheritedCtx.groupId });
      flatItems.push({
        id,
        name: layerName,
        type: 'Vector',
        boundingBox: box,
        _rawBox: rawBox,
        _xmlParts: [serializeSvgFragment(el, rootSvg, inheritedCtx.opacity)],
        _rawIds: [id],
        _groupId: inheritedCtx.groupId,
        unparsedEffects
      });
    }

    const initialCtx = { opacity: 1, mixBlendMode: 'normal', shadows: null, filters: null, groupId: undefined, groupName: undefined };
    Array.from(rootSvg.children).forEach(child => walk(child, initialCtx));

    // Coalesce identical-bounds stacked <rect> fills (e.g. hero_banner + hero_glow) into multi-layer fills
    const dedupedItems = [];
    for (const item of flatItems) {
      if (item.type === 'Box') {
        const match = dedupedItems.find(
          prev => prev.type === 'Box' && boxesMatch(prev.boundingBox, item.boundingBox, 2)
        );
        if (match) {
          match.style = match.style || {};
          if (item.style?.fills?.length) {
            match.style.fills = [...(match.style.fills || []), ...item.style.fills];
          }
          if (!match.style.border && item.style?.border) {
            match.style.border = item.style.border;
          }
          if (!match.style.borderRadius && item.style?.borderRadius) {
            match.style.borderRadius = item.style.borderRadius;
          }
          match._rawIds.push(...(item._rawIds || []));
          continue;
        }
      }
      dedupedItems.push(item);
    }

    // Merge border shells into matching Box
    const boxes = dedupedItems.filter(n => n.type === 'Box');
    for (const shell of borderShells) {
      const target = boxes.find(b => boxesMatch(b.boundingBox, shell.box, 4));
      if (target) {
        target.style = target.style || {};
        target.style.border = shell.border;
        if (!target.style.borderRadius && shell.borderRadius) {
          target.style.borderRadius = shell.borderRadius;
        }
        target._rawIds.push(shell.rawId);
      } else {
        const id = `box_${boxIdx++}`;
        const newBox = {
          id,
          name: shell.name,
          type: 'Box',
          boundingBox: shell.box,
          style: { border: shell.border, ...(shell.borderRadius ? { borderRadius: shell.borderRadius } : {}) },
          _rawIds: [shell.rawId],
          unparsedEffects: []
        };
        dedupedItems.push(newBox);
        boxes.push(newBox);
      }
    }

    // Merge backdropFilters into matching Box
    for (const ef of backdropEffects) {
      const target = boxes.find(b => boxesMatch(b.boundingBox, ef.box, 4));
      if (target) {
        target.style = target.style || {};
        target.style.backdropFilters = [...(target.style.backdropFilters || []), ...ef.backdropFilters];
        target._rawIds.push(ef.rawId);
      }
    }

    // Propagate clipsContent onto matching Box containers
    for (const ch of clipHints) {
      const target = boxes.find(b => boxesMatch(b.boundingBox, ch.box, 4));
      if (target) {
        target.clipsContent = true;
      }
    }

    // Smarter vector fragment merging: same compact group OR proximity pad=4 up to 64x64
    const mergedNodes = [];
    const consumed = new Set();
    for (let i = 0; i < dedupedItems.length; i++) {
      if (consumed.has(i)) continue;
      const a = dedupedItems[i];
      if (a.type === 'Vector') {
        const group = [a];
        let uBox = { ...a.boundingBox };
        let changed = true;
        while (changed) {
          changed = false;
          for (let j = i + 1; j < dedupedItems.length; j++) {
            if (consumed.has(j)) continue;
            const b = dedupedItems[j];
            if (b.type !== 'Vector') continue;
            const sameGroup = a._groupId && b._groupId && a._groupId === b._groupId;
            const near = boxesOverlap(uBox, b.boundingBox, 4);
            if (sameGroup || near) {
              const nextBox = unionBox([...group.map(g => g.boundingBox), b.boundingBox]);
              if (nextBox.width <= 64 && nextBox.height <= 64) {
                group.push(b);
                uBox = nextBox;
                consumed.add(j);
                changed = true;
              }
            }
          }
        }
        const innerXml = group.flatMap(g => g._xmlParts || []).join('');
        const rawUBox = unionRawBox(group.map(g => g._rawBox || g.boundingBox));
        const assetId = registerSvgAsset(assets, innerXml, rawUBox, rootSvg);

        mergedNodes.push({
          id: a.id,
          name: a.name || a._groupId,
          type: 'Vector',
          boundingBox: uBox,
          media: { assetId },
          _rawIds: group.flatMap(g => g._rawIds),
          _groupId: a._groupId,
          unparsedEffects: group.flatMap(g => g.unparsedEffects || [])
        });
      } else {
        mergedNodes.push(a);
      }
    }

    return { viewport, assets, flatNodes: mergedNodes, rawRegistry };
  }

  return {
    extractL1Scene,
    isOutlinedTextPath,
    estimateOutlinedFontSize,
    wrapStandaloneSvg
  };
});
