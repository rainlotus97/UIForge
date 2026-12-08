(function (root, factory) {
  const utils = typeof module === 'object' && module.exports
    ? require('./utils')
    : root.IR2.Utils;
  const api = factory(utils);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.StyleParser = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils) {
  const { normalizeColor, parseColorRgba, clamp, round, shortHash } = Utils;

  function normalizeStopColor(rawColor, stopOp = 1) {
    const raw = rawColor || '#000000';
    const op = Number.isFinite(stopOp) ? stopOp : 1;
    const rgba = parseColorRgba(raw);
    if (rgba) {
      const effA = clamp(rgba.a * op, 0, 1);
      if (effA <= 0.005) {
        return `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, 0)`;
      }
      return normalizeColor(raw, op) || `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${round(effA, 3)})`;
    }
    return normalizeColor(raw, op) || '#000000';
  }

  function applyOpacityToPaint(paint, opacity = 1) {
    if (!paint || !Number.isFinite(opacity) || opacity >= 0.995) return paint;
    if (opacity <= 0.005) return null;
    if (paint.type === 'solid') {
      const nextColor = normalizeColor(paint.color?.value, opacity);
      if (!nextColor) return null;
      return { ...paint, color: { value: nextColor } };
    }
    if (paint.type === 'linearGradient' || paint.type === 'radialGradient' || paint.type === 'image') {
      return { ...paint, opacity: round((paint.opacity ?? 1) * opacity, 3) };
    }
    return paint;
  }

  const SUPPORTED_BLEND_MODES = new Set([
    'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
    'color-dodge', 'color-burn', 'hard-light', 'soft-light',
    'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity'
  ]);

  function queryDefByUrl(rootSvg, rawValue) {
    if (!rawValue || !rootSvg) return null;
    const m = String(rawValue).match(/url\(["']?#([^"')]+)["']?\)/);
    if (!m) return null;
    const id = m[1];
    try {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return rootSvg.querySelector('#' + CSS.escape(id));
      }
      return rootSvg.querySelector(`[id="${id.replace(/"/g, '\\"')}"]`);
    } catch (_) {
      return null;
    }
  }

  function parseStopOffset(raw) {
    if (!raw) return 0;
    const s = String(raw).trim();
    if (s.endsWith('%')) return round(parseFloat(s) / 100, 4);
    return round(parseFloat(s) || 0, 4);
  }

  function parseCoordValue(raw, fallback, refSpan = 1) {
    if (raw === null || raw === undefined || raw === '') return fallback;
    const s = String(raw).trim();
    if (s.endsWith('%')) return parseFloat(s) / 100;
    const n = parseFloat(s);
    if (!Number.isFinite(n)) return fallback;
    return refSpan > 0 ? n / refSpan : n;
  }

  function applyTransformStrToPoint(pt, transformStr) {
    if (!transformStr) return pt;
    let { x, y } = pt;
    const regex = /(matrix|translate|scale|rotate)\(([^)]+)\)/gi;
    let m;
    while ((m = regex.exec(transformStr)) !== null) {
      const fn = m[1].toLowerCase();
      const nums = m[2].split(/[\s,]+/).map(Number).filter(Number.isFinite);
      if (fn === 'matrix' && nums.length === 6) {
        const [a, b, c, d, e, f] = nums;
        const nx = a * x + c * y + e;
        const ny = b * x + d * y + f;
        x = nx; y = ny;
      } else if (fn === 'translate' && nums.length >= 1) {
        x += nums[0];
        y += nums[1] || 0;
      } else if (fn === 'scale' && nums.length >= 1) {
        x *= nums[0];
        y *= (nums[1] ?? nums[0]);
      } else if (fn === 'rotate' && nums.length >= 1) {
        const rad = (nums[0] * Math.PI) / 180;
        const cx = nums[1] || 0;
        const cy = nums[2] || 0;
        const dx = x - cx;
        const dy = y - cy;
        x = cx + dx * Math.cos(rad) - dy * Math.sin(rad);
        y = cy + dx * Math.sin(rad) + dy * Math.cos(rad);
      }
    }
    return { x, y };
  }

  function collectGradientChain(gradEl, rootSvg) {
    const chain = [];
    const seen = new Set();
    let cur = gradEl;
    let guard = 0;
    while (cur && guard++ < 6) {
      chain.push(cur);
      const id = cur.getAttribute('id');
      if (id) seen.add(id);
      const href = cur.getAttribute('href') || cur.getAttribute('xlink:href');
      if (!href || !href.startsWith('#') || !rootSvg) break;
      const nextId = href.slice(1);
      if (seen.has(nextId)) break;
      cur = queryDefByUrl(rootSvg, `url(#${nextId})`);
    }
    return chain;
  }

  function getChainAttr(chain, attrName) {
    for (const node of chain) {
      const val = node.getAttribute(attrName);
      if (val !== null && val !== undefined && val !== '') return val;
    }
    return null;
  }

  function getChainStops(chain) {
    for (const node of chain) {
      const stops = Array.from(node.querySelectorAll('stop'));
      if (stops.length > 0) return stops;
    }
    return [];
  }

  /** Parse <linearGradient> into IR2 linearGradient Paint */
  function parseLinearGradient(gradEl, fillOpacity = 1, targetBox = null, rootSvg = null) {
    const chain = collectGradientChain(gradEl, rootSvg || gradEl.ownerSVGElement || null);
    const units = getChainAttr(chain, 'gradientUnits') || 'objectBoundingBox';
    const isUserSpace = units === 'userSpaceOnUse';
    const w = isUserSpace && targetBox && targetBox.width > 0 ? targetBox.width : 1;
    const h = isUserSpace && targetBox && targetBox.height > 0 ? targetBox.height : 1;
    const ox = isUserSpace && targetBox ? targetBox.x : 0;
    const oy = isUserSpace && targetBox ? targetBox.y : 0;

    const rawX1 = getChainAttr(chain, 'x1');
    const rawY1 = getChainAttr(chain, 'y1');
    const rawX2 = getChainAttr(chain, 'x2');
    const rawY2 = getChainAttr(chain, 'y2');

    let p1 = {
      x: isUserSpace && rawX1 !== null && !String(rawX1).endsWith('%') ? parseFloat(rawX1) : parseCoordValue(rawX1, 0, 1),
      y: isUserSpace && rawY1 !== null && !String(rawY1).endsWith('%') ? parseFloat(rawY1) : parseCoordValue(rawY1, 0, 1)
    };
    let p2 = {
      x: isUserSpace && rawX2 !== null && !String(rawX2).endsWith('%') ? parseFloat(rawX2) : parseCoordValue(rawX2, 1, 1),
      y: isUserSpace && rawY2 !== null && !String(rawY2).endsWith('%') ? parseFloat(rawY2) : parseCoordValue(rawY2, 0, 1)
    };

    const gt = getChainAttr(chain, 'gradientTransform');
    if (gt) {
      p1 = applyTransformStrToPoint(p1, gt);
      p2 = applyTransformStrToPoint(p2, gt);
    }

    if (isUserSpace && targetBox) {
      p1 = { x: (p1.x - ox) / w, y: (p1.y - oy) / h };
      p2 = { x: (p2.x - ox) / w, y: (p2.y - oy) / h };
    }

    const dx = (p2.x - p1.x) * (targetBox?.width || 1);
    const dy = (p2.y - p1.y) * (targetBox?.height || 1);

    let angle = round((Math.atan2(dy, dx) * 180) / Math.PI + 90);
    if (angle < 0) angle += 360;
    angle = angle % 360;

    const stops = getChainStops(chain).map(stop => {
      const stopColor = stop.getAttribute('stop-color') || (stop.style && stop.style.stopColor) || '#000000';
      const rawStopOp = stop.getAttribute('stop-opacity') ?? (stop.style && stop.style.stopOpacity !== '' ? stop.style.stopOpacity : null) ?? '1';
      const stopOp = parseFloat(rawStopOp);
      return {
        color: { value: normalizeStopColor(stopColor, stopOp) },
        position: parseStopOffset(stop.getAttribute('offset'))
      };
    });

    const paint = {
      type: 'linearGradient',
      angle,
      startPoint: { x: round(p1.x, 3), y: round(p1.y, 3) },
      endPoint: { x: round(p2.x, 3), y: round(p2.y, 3) },
      stops
    };
    if (fillOpacity < 0.995) paint.opacity = round(fillOpacity, 3);
    return paint;
  }

  /** Parse <radialGradient> into IR2 radialGradient Paint */
  function parseRadialGradient(gradEl, fillOpacity = 1, targetBox = null, rootSvg = null) {
    const chain = collectGradientChain(gradEl, rootSvg || gradEl.ownerSVGElement || null);
    const units = getChainAttr(chain, 'gradientUnits') || 'objectBoundingBox';
    const isUserSpace = units === 'userSpaceOnUse';

    let cx = parseCoordValue(getChainAttr(chain, 'cx'), 0.5, 1);
    let cy = parseCoordValue(getChainAttr(chain, 'cy'), 0.5, 1);
    let r = parseCoordValue(getChainAttr(chain, 'r'), 0.5, 1);

    if (isUserSpace && targetBox && targetBox.width > 0 && targetBox.height > 0) {
      cx = (cx - targetBox.x) / targetBox.width;
      cy = (cy - targetBox.y) / targetBox.height;
      r = r / Math.max(targetBox.width, targetBox.height);
    }

    const gt = getChainAttr(chain, 'gradientTransform');
    if (gt) {
      const pt = applyTransformStrToPoint({ x: cx, y: cy }, gt);
      cx = pt.x;
      cy = pt.y;
    }

    const stops = getChainStops(chain).map(stop => {
      const stopColor = stop.getAttribute('stop-color') || (stop.style && stop.style.stopColor) || '#000000';
      const rawStopOp = stop.getAttribute('stop-opacity') ?? (stop.style && stop.style.stopOpacity !== '' ? stop.style.stopOpacity : null) ?? '1';
      const stopOp = parseFloat(rawStopOp);
      return {
        color: { value: normalizeStopColor(stopColor, stopOp) },
        position: parseStopOffset(stop.getAttribute('offset'))
      };
    });

    const paint = {
      type: 'radialGradient',
      shape: 'circle',
      center: { x: round(cx, 3), y: round(cy, 3) },
      radiusX: round(r, 3),
      radiusY: round(r, 3),
      stops
    };
    if (fillOpacity < 0.995) paint.opacity = round(fillOpacity, 3);
    return paint;
  }

  /** Parse <pattern><image> bitmap fill and register into assets */
  function parsePatternImage(patternEl, fillOpacity, assets) {
    const imgEl = patternEl.querySelector('image');
    const useEl = patternEl.querySelector('use');
    let targetImg = imgEl;
    if (!targetImg && useEl) {
      const ref = useEl.getAttribute('href') || useEl.getAttribute('xlink:href');
      if (ref && ref.startsWith('#')) {
        targetImg = patternEl.ownerSVGElement?.querySelector(ref) || null;
      }
    }
    if (!targetImg) return null;

    const href = targetImg.getAttribute('href') || targetImg.getAttribute('xlink:href') || '';
    if (!href) return null;

    const assetId = `img_${shortHash(href.slice(0, 200) + href.length)}`;
    if (assets && !assets[assetId]) {
      const kind = href.includes('image/webp') ? 'webp' : href.includes('image/jpeg') ? 'jpg' : 'png';
      assets[assetId] = {
        id: assetId,
        kind,
        content: href,
        intrinsicSize: {
          width: round(parseFloat(targetImg.getAttribute('width') || '0')),
          height: round(parseFloat(targetImg.getAttribute('height') || '0'))
        }
      };
    }

    const paint = {
      type: 'image',
      assetId,
      objectFit: 'cover'
    };
    if (fillOpacity < 0.995) paint.opacity = round(fillOpacity, 3);
    return paint;
  }

  function resolveConcreteColor(rawColor, cs, el) {
    if (!rawColor) return rawColor;
    if (String(rawColor).trim().toLowerCase() === 'currentcolor') {
      return (cs && cs.color) || (el && el.getAttribute('color')) || '#FFFFFF';
    }
    return rawColor;
  }

  /** Resolve fill paint (solid / linearGradient / radialGradient / pattern image) */
  function resolveFillPaint(el, cs, rootSvg, assets, targetBox = null) {
    const rawFill = el.getAttribute('fill') || (cs && cs.fill) || '';
    const fillOpAttr = el.getAttribute('fill-opacity');
    const fillOpacity = parseFloat(fillOpAttr ?? (cs && cs.fillOpacity) ?? '1');
    if (rawFill === 'none' || fillOpacity <= 0.005) return null;

    const defEl = queryDefByUrl(rootSvg, rawFill);
    if (defEl) {
      const tag = defEl.tagName.toLowerCase();
      if (tag === 'lineargradient') return parseLinearGradient(defEl, fillOpacity, targetBox, rootSvg);
      if (tag === 'radialgradient') return parseRadialGradient(defEl, fillOpacity, targetBox, rootSvg);
      if (tag === 'pattern') return parsePatternImage(defEl, fillOpacity, assets);
    }

    const concrete = resolveConcreteColor((cs && cs.fill) || rawFill, cs, el);
    const colorVal = normalizeColor(concrete, fillOpacity);
    if (!colorVal) return null;
    return { type: 'solid', color: { value: colorVal } };
  }

  /** Resolve stroke border (solid / dashed / dotted / linearGradient) */
  function resolveBorder(el, cs, rootSvg, assets, targetBox = null) {
    const rawStroke = el.getAttribute('stroke') || (cs && cs.stroke) || '';
    const strokeOpAttr = el.getAttribute('stroke-opacity');
    const strokeOpacity = parseFloat(strokeOpAttr ?? (cs && cs.strokeOpacity) ?? '1');
    const width = parseFloat(el.getAttribute('stroke-width') ?? (cs && cs.strokeWidth) ?? '0');
    if (!rawStroke || rawStroke === 'none' || width <= 0 || strokeOpacity <= 0.005) return null;

    let paint = null;
    const defEl = queryDefByUrl(rootSvg, rawStroke);
    if (defEl && defEl.tagName.toLowerCase() === 'lineargradient') {
      paint = parseLinearGradient(defEl, strokeOpacity, targetBox, rootSvg);
    } else {
      const concrete = resolveConcreteColor((cs && cs.stroke) || rawStroke, cs, el);
      const colorVal = normalizeColor(concrete, strokeOpacity);
      if (!colorVal) return null;
      paint = { type: 'solid', color: { value: colorVal } };
    }

    const rawDash = el.getAttribute('stroke-dasharray') || (cs && cs.strokeDasharray) || '';
    let style = 'solid';
    let dashArray;
    if (rawDash && rawDash !== 'none') {
      const nums = rawDash.split(/[\s,]+/).map(Number).filter(n => Number.isFinite(n) && n > 0);
      if (nums.length > 0) {
        style = nums[0] <= width * 1.5 ? 'dotted' : 'dashed';
        dashArray = nums.map(n => round(n, 1));
      }
    }

    const side = { width: round(width, 2), style, paint };
    if (dashArray) side.dashArray = dashArray;

    return { align: 'inside', all: side };
  }

  /** Parse corner radius for <rect>, <circle>, <ellipse>, and rounded-rect <path> at any origin */
  function parseCornerRadius(el, box = null) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'circle' || tag === 'ellipse') {
      return { topLeft: 9999, topRight: 9999, bottomRight: 9999, bottomLeft: 9999 };
    }

    if (tag === 'rect') {
      const rx = parseFloat(el.getAttribute('rx') || el.getAttribute('ry') || '0');
      const ry = parseFloat(el.getAttribute('ry') || el.getAttribute('rx') || '0');
      if (rx > 0 || ry > 0) {
        const r = round(rx);
        const cr = { topLeft: r, topRight: r, bottomRight: r, bottomLeft: r };
        if (Math.abs(rx - ry) > 0.5) {
          const rY = round(ry);
          cr.ellipticalY = { topLeft: rY, topRight: rY, bottomRight: rY, bottomLeft: rY };
        }
        return cr;
      }
      return undefined;
    }

    if (tag === 'path') {
      const d = (el.getAttribute('d') || '').trim();
      const subpaths = d.split(/(?=[Mm])/).filter(s => s.trim().length > 0);
      if (subpaths.length !== 1) return undefined;
      let lb = null;
      try {
        if (typeof el.getBBox === 'function') {
          const rawB = el.getBBox();
          if (rawB && rawB.width > 0 && rawB.height > 0) lb = rawB;
        }
      } catch (_) { }
      const bx = lb ? lb.x : (box ? box.x : 0);
      const by = lb ? lb.y : (box ? box.y : 0);
      const scaleX = lb && box && box.width > 0 ? box.width / lb.width : 1;
      const scaleY = lb && box && box.height > 0 ? box.height / lb.height : 1;
      const bw = lb ? lb.width : (box ? box.width : 0);
      const bh = lb ? lb.height : (box ? box.height : 0);
      const maxR = box && box.width > 0 && box.height > 0 ? Math.min(box.width, box.height) * 0.5 + 1 : 120;

      // Extract all anchor vertices along the path to detect sharp vs rounded corners independently
      const vertices = [];
      const cmdRe = /([MLHVCSQTAZ])([^MLHVCSQTAZ]*)/gi;
      let cx = 0, cy = 0, sx = 0, sy = 0, cm;
      while ((cm = cmdRe.exec(d)) !== null) {
        const rawCmd = cm[1];
        const cmd = rawCmd.toUpperCase();
        const isRel = rawCmd !== cmd;
        const nums = (cm[2].match(/-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) || []).map(Number);
        if (cmd === 'Z') {
          cx = sx; cy = sy;
          continue;
        }
        if (cmd === 'M') {
          for (let i = 0; i + 1 < nums.length; i += 2) {
            cx = isRel ? cx + nums[i] : nums[i];
            cy = isRel ? cy + nums[i + 1] : nums[i + 1];
            if (i === 0) { sx = cx; sy = cy; }
            vertices.push({ x: cx, y: cy });
          }
        } else if (cmd === 'L' || cmd === 'T') {
          for (let i = 0; i + 1 < nums.length; i += 2) {
            cx = isRel ? cx + nums[i] : nums[i];
            cy = isRel ? cy + nums[i + 1] : nums[i + 1];
            vertices.push({ x: cx, y: cy });
          }
        } else if (cmd === 'H') {
          for (const n of nums) {
            cx = isRel ? cx + n : n;
            vertices.push({ x: cx, y: cy });
          }
        } else if (cmd === 'V') {
          for (const n of nums) {
            cy = isRel ? cy + n : n;
            vertices.push({ x: cx, y: cy });
          }
        } else if (cmd === 'C') {
          for (let i = 0; i + 5 < nums.length; i += 6) {
            cx = isRel ? cx + nums[i + 4] : nums[i + 4];
            cy = isRel ? cy + nums[i + 5] : nums[i + 5];
            vertices.push({ x: cx, y: cy });
          }
        } else if (cmd === 'S' || cmd === 'Q') {
          for (let i = 0; i + 3 < nums.length; i += 4) {
            cx = isRel ? cx + nums[i + 2] : nums[i + 2];
            cy = isRel ? cy + nums[i + 3] : nums[i + 3];
            vertices.push({ x: cx, y: cy });
          }
        } else if (cmd === 'A') {
          for (let i = 0; i + 6 < nums.length; i += 7) {
            cx = isRel ? cx + nums[i + 5] : nums[i + 5];
            cy = isRel ? cy + nums[i + 6] : nums[i + 6];
            vertices.push({ x: cx, y: cy });
          }
        }
      }

      if (vertices.length >= 4 && bw > 0 && bh > 0) {
        const eps = 1.5;
        const limitR = Math.min(120, maxR);
        const inferCorner = (cornerX, cornerY, dxSign, dySign) => {
          // If path visits the exact sharp corner vertex, radius is 0
          if (vertices.some(v => Math.abs(v.x - cornerX) <= eps && Math.abs(v.y - cornerY) <= eps)) {
            return 0;
          }
          const onVertEdge = vertices
            .filter(v => Math.abs(v.x - cornerX) <= eps && (v.y - cornerY) * dySign > eps)
            .map(v => Math.abs(v.y - cornerY) * scaleY)
            .filter(r => r > 0 && r <= limitR);
          const onHorizEdge = vertices
            .filter(v => Math.abs(v.y - cornerY) <= eps && (v.x - cornerX) * dxSign > eps)
            .map(v => Math.abs(v.x - cornerX) * scaleX)
            .filter(r => r > 0 && r <= limitR);
          if (onVertEdge.length > 0 && onHorizEdge.length > 0) {
            return round(Math.min(Math.min(...onVertEdge), Math.min(...onHorizEdge)));
          }
          return 0;
        };

        const tl = inferCorner(bx, by, 1, 1);
        const tr = inferCorner(bx + bw, by, -1, 1);
        const br = inferCorner(bx + bw, by + bh, -1, -1);
        const bl = inferCorner(bx, by + bh, 1, -1);
        if (tl > 0 || tr > 0 || br > 0 || bl > 0) {
          return { topLeft: tl, topRight: tr, bottomRight: br, bottomLeft: bl };
        }
      }

      // Fallback for paths without getBBox/bounds
      const mStart = d.match(/^M\s*([-\d.]+)[\s,]+([-\d.]+)\s*([CLHA])/i);
      if (mStart) {
        const sx0 = parseFloat(mStart[1]);
        const sy0 = parseFloat(mStart[2]);
        const cmd = mStart[3].toUpperCase();
        let val = 0;
        if ((cmd === 'C' || cmd === 'A') && Math.abs(sx0 - bx) <= 6) {
          val = (sy0 - by) * scaleY;
        } else if ((cmd === 'L' || cmd === 'H') && Math.abs(sy0 - by) <= 6) {
          val = (sx0 - bx) * scaleX;
        }
        if (val > 0 && val <= Math.min(120, maxR)) {
          const r = round(val);
          return { topLeft: r, topRight: r, bottomRight: r, bottomLeft: r };
        }
      }
    }

    return undefined;
  }

  /** Parse SVG <filter> (supports Figma, MasterGo, Illustrator, Sketch & Inkscape drop/inner shadows + blurs) */
  function parseSvgFilterDef(filterEl) {
    const shadows = [];
    const filters = [];
    const unparsedEffects = [];

    const children = Array.from(filterEl.children);
    const hasShadowSignal = children.some(c => {
      const tag = c.tagName.toLowerCase();
      return tag === 'fedropshadow' || tag === 'feoffset' || tag === 'fecolormatrix' || tag === 'fecomposite';
    });

    let pendingOffset = null;
    let pendingBlur = null;
    let pendingSpread = 0;
    let pendingColor = 'rgba(0, 0, 0, 0.25)';
    let pendingInner = false;
    let hasPassData = false;

    const flushPass = () => {
      if (!hasPassData) return;
      if (pendingOffset !== null || pendingBlur !== null) {
        shadows.push({
          type: pendingInner ? 'inner' : 'drop',
          x: pendingOffset ? pendingOffset.x : 0,
          y: pendingOffset ? pendingOffset.y : 0,
          blur: pendingBlur !== null ? pendingBlur : 0,
          spread: pendingSpread,
          color: { value: pendingColor }
        });
      }
      pendingOffset = null;
      pendingBlur = null;
      pendingSpread = 0;
      pendingColor = 'rgba(0, 0, 0, 0.25)';
      pendingInner = false;
      hasPassData = false;
    };

    for (const child of children) {
      const t = child.tagName.toLowerCase();
      const resAttr = (child.getAttribute('result') || '').toLowerCase();
      if (resAttr.includes('innershadow')) pendingInner = true;

      if (t === 'fedropshadow') {
        const dx = parseFloat(child.getAttribute('dx') || '0');
        const dy = parseFloat(child.getAttribute('dy') || '0');
        const std = parseFloat(child.getAttribute('stdDeviation') || '0');
        const fc = child.getAttribute('flood-color') || '#000000';
        const fo = parseFloat(child.getAttribute('flood-opacity') ?? '1');
        shadows.push({
          type: 'drop',
          x: round(dx),
          y: round(dy),
          blur: round(std * 2),
          spread: 0,
          color: { value: normalizeColor(fc, fo) || 'rgba(0, 0, 0, 0.25)' }
        });
      } else if (t === 'feoffset') {
        if (pendingOffset !== null && pendingBlur !== null) {
          flushPass();
        }
        pendingOffset = {
          x: round(parseFloat(child.getAttribute('dx') || '0')),
          y: round(parseFloat(child.getAttribute('dy') || '0'))
        };
        hasPassData = true;
      } else if (t === 'fegaussianblur') {
        const std = parseFloat(child.getAttribute('stdDeviation') || '0');
        if (hasShadowSignal) {
          pendingBlur = round(std * 2);
          hasPassData = true;
        } else if (std > 0) {
          filters.push({ type: 'blur', radius: round(std, 1) });
        }
      } else if (t === 'feflood') {
        const fo = parseFloat(child.getAttribute('flood-opacity') ?? '1');
        const fc = child.getAttribute('flood-color');
        if (fc && fo > 0.005) {
          pendingColor = normalizeColor(fc, fo) || pendingColor;
          hasPassData = true;
        }
      } else if (t === 'femorphology') {
        const op = (child.getAttribute('operator') || '').toLowerCase();
        const rad = parseFloat(child.getAttribute('radius') || '0');
        if (Number.isFinite(rad) && rad > 0) {
          pendingSpread = op === 'erode' ? -round(rad) : round(rad);
          hasPassData = true;
        }
      } else if (t === 'fecolormatrix') {
        const inAttr = (child.getAttribute('in') || '').toLowerCase();
        const vals = (child.getAttribute('values') || '').trim().split(/[\s,]+/).map(Number);
        if (inAttr === 'sourcealpha' && (pendingOffset !== null || pendingBlur !== null)) {
          flushPass();
        }
        if (vals.length === 20 && inAttr !== 'sourcealpha' && vals[18] <= 1.005) {
          const r = Math.round(Math.max(0, Math.min(255, (vals[4] || 0) * 255)));
          const g = Math.round(Math.max(0, Math.min(255, (vals[9] || 0) * 255)));
          const b = Math.round(Math.max(0, Math.min(255, (vals[14] || 0) * 255)));
          const a = Math.max(0, Math.min(1, Number.isFinite(vals[18]) ? vals[18] : 0.25));
          pendingColor = normalizeColor(`rgba(${r},${g},${b},${a})`) || pendingColor;
          hasPassData = true;
        }
      } else if (t === 'fecomposite') {
        const op = (child.getAttribute('operator') || '').toLowerCase();
        const in2 = (child.getAttribute('in2') || '').toLowerCase();
        if (op === 'arithmetic' && in2 === 'sourcealpha') {
          pendingInner = true;
        }
      } else if (t === 'feblend') {
        if (resAttr.includes('shadow') && (pendingOffset !== null || pendingBlur !== null)) {
          flushPass();
        }
      } else if (t === 'femerge' || t === 'femergenode') {
        // helper compositing primitives
      } else {
        unparsedEffects.push(`svgFilter:${t}`);
      }
    }

    flushPass();

    return { shadows, filters, unparsedEffects };
  }

  function parseCssFilterString(str) {
    const out = [];
    if (!str || str === 'none') return out;
    const regex = /([a-z-]+)\(([^)]+)\)/gi;
    let m;
    while ((m = regex.exec(str)) !== null) {
      const fn = m[1].toLowerCase();
      const valStr = m[2].trim();
      const num = parseFloat(valStr);
      if (fn === 'blur' && Number.isFinite(num)) out.push({ type: 'blur', radius: round(num, 1) });
      else if (fn === 'brightness' && Number.isFinite(num)) out.push({ type: 'brightness', value: valStr.endsWith('%') ? num / 100 : num });
      else if (fn === 'contrast' && Number.isFinite(num)) out.push({ type: 'contrast', value: valStr.endsWith('%') ? num / 100 : num });
      else if (fn === 'saturate' && Number.isFinite(num)) out.push({ type: 'saturate', value: valStr.endsWith('%') ? num / 100 : num });
      else if (fn === 'grayscale' && Number.isFinite(num)) out.push({ type: 'grayscale', value: valStr.endsWith('%') ? num / 100 : num });
      else if (fn === 'hue-rotate' && Number.isFinite(num)) out.push({ type: 'hueRotate', deg: round(num) });
      else if (fn === 'invert' && Number.isFinite(num)) out.push({ type: 'invert', value: valStr.endsWith('%') ? num / 100 : num });
      else if (fn === 'sepia' && Number.isFinite(num)) out.push({ type: 'sepia', value: valStr.endsWith('%') ? num / 100 : num });
    }
    return out;
  }

  function parseTransform(el) {
    const raw = el.getAttribute('transform');
    if (!raw || raw === 'none') return undefined;
    const tr = {};
    const regex = /(translate|scale|rotate|skewX|skewY|matrix)\(([^)]+)\)/gi;
    let m;
    while ((m = regex.exec(raw)) !== null) {
      const fn = m[1].toLowerCase();
      const nums = m[2].split(/[\s,]+/).map(Number).filter(Number.isFinite);
      if (fn === 'translate' && nums.length >= 1) tr.translate = { x: round(nums[0], 2), y: round(nums[1] || 0, 2) };
      else if (fn === 'scale' && nums.length >= 1) tr.scale = { x: round(nums[0], 3), y: round(nums[1] ?? nums[0], 3) };
      else if (fn === 'rotate' && nums.length >= 1) tr.rotate = { z: round(nums[0], 2) };
      else if (fn === 'skewx' && nums.length >= 1) tr.skew = { ...(tr.skew || {}), x: round(nums[0], 2) };
      else if (fn === 'skewy' && nums.length >= 1) tr.skew = { ...(tr.skew || {}), y: round(nums[0], 2) };
      else if (fn === 'matrix' && nums.length === 6) tr.matrix = nums.map(n => round(n, 4));
    }
    return Object.keys(tr).length > 0 ? tr : undefined;
  }

  /** Extract full IR2 style object, merging inherited <g> context */
  function extractFullStyle(el, cs, rootSvg, assets, inheritedCtx = {}) {
    const style = {};
    const unparsedEffects = [];
    const targetBox = inheritedCtx.targetBox || null;

    const fillPaint = resolveFillPaint(el, cs, rootSvg, assets, targetBox);
    if (fillPaint) style.fills = [fillPaint];

    const border = resolveBorder(el, cs, rootSvg, assets, targetBox);
    if (border) style.border = border;

    const cornerRadius = parseCornerRadius(el, targetBox);
    if (cornerRadius) style.borderRadius = cornerRadius;

    const ownOpacity = parseFloat(el.getAttribute('opacity') ?? (cs && cs.opacity) ?? '1');
    const inheritedOpacity = inheritedCtx.opacity ?? 1;
    const combinedOpacity = (Number.isFinite(ownOpacity) ? ownOpacity : 1) * inheritedOpacity;
    const bakeOpacity = inheritedCtx.bakeOpacity !== false;
    if (combinedOpacity < 0.995) {
      if (bakeOpacity) {
        if (style.fills) {
          style.fills = style.fills.map(f => applyOpacityToPaint(f, combinedOpacity)).filter(Boolean);
          if (style.fills.length === 0) delete style.fills;
        }
        if (style.border && style.border.all && style.border.all.paint) {
          const nextBorderPaint = applyOpacityToPaint(style.border.all.paint, combinedOpacity);
          if (nextBorderPaint) {
            style.border.all.paint = nextBorderPaint;
          } else {
            delete style.border;
          }
        }
      } else {
        style.opacity = round(combinedOpacity, 3);
      }
    }

    const ownBlend = ((cs && cs.mixBlendMode) || el.getAttribute('mix-blend-mode') || 'normal').toLowerCase();
    const blend = ownBlend !== 'normal' ? ownBlend : (inheritedCtx.mixBlendMode || 'normal');
    if (blend !== 'normal' && SUPPORTED_BLEND_MODES.has(blend)) {
      style.mixBlendMode = blend;
    }

    const rawFilter = el.getAttribute('filter') || (cs && cs.filter) || '';
    if (rawFilter && rawFilter !== 'none') {
      const filterDef = queryDefByUrl(rootSvg, rawFilter);
      if (filterDef && filterDef.tagName.toLowerCase() === 'filter') {
        const parsed = parseSvgFilterDef(filterDef);
        if (parsed.shadows.length) style.shadows = parsed.shadows;
        if (parsed.filters.length) style.filters = parsed.filters;
        unparsedEffects.push(...parsed.unparsedEffects);
      } else {
        const cssFilters = parseCssFilterString(rawFilter);
        if (cssFilters.length) style.filters = cssFilters;
        else unparsedEffects.push(`cssFilter:${rawFilter}`);
      }
    }

    if (Array.isArray(inheritedCtx.shadows) && inheritedCtx.shadows.length) {
      style.shadows = [...(style.shadows || []), ...inheritedCtx.shadows];
    }
    if (Array.isArray(inheritedCtx.filters) && inheritedCtx.filters.length) {
      style.filters = [...(style.filters || []), ...inheritedCtx.filters];
    }

    const rawBackdrop = (cs && (cs.backdropFilter || cs.webkitBackdropFilter)) || '';
    if (rawBackdrop && rawBackdrop !== 'none') {
      const bf = parseCssFilterString(rawBackdrop);
      if (bf.length) style.backdropFilters = bf;
    }

    const transform = parseTransform(el);
    if (transform) style.transform = transform;

    const rawMask = el.getAttribute('mask');
    if (rawMask) unparsedEffects.push(`svgMask:${rawMask}`);

    return {
      style: Object.keys(style).length > 0 ? style : undefined,
      unparsedEffects
    };
  }

  return {
    queryDefByUrl,
    parseLinearGradient,
    parseRadialGradient,
    parseSvgFilterDef,
    resolveFillPaint,
    resolveBorder,
    parseCornerRadius,
    parseCssFilterString,
    parseTransform,
    extractFullStyle,
    applyOpacityToPaint,
    normalizeStopColor
  };
});
