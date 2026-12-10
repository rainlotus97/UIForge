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
  const { round, normalizeColor, boxesMatch, boxesOverlap, boxContains, unionBox, shortHash, namespaceSvgIds } = Utils;
  const { resolveFillPaint, parseCornerRadius, parseCssFilterString, extractFullStyle, queryDefByUrl, parseSvgFilterDef, applyOpacityToPaint } = StyleParser;

  const IGNORE_TAGS = new Set([
    'defs', 'clippath', 'mask', 'pattern', 'symbol', 'style',
    'title', 'desc', 'metadata', 'lineargradient', 'radialgradient', 'filter'
  ]);

  const ICON_NAME_RE = /^(ic|icon|logo|arrow|chevron|close|badge_icon|glyph)/i;
  const INTERACTIVE_OR_CONTAINER_RE = /^(switch|toggle|btn|button|badge|pill|card|section|trigger|profile|header|row|col|grid)/i;

  function extractSubpathBoxes(d) {
    if (typeof d !== 'string' || !d) return [];
    const tokens = d.match(/[MLHVCSQTAZmlhvcsqtaz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
    if (!tokens || tokens.length < 3) return [];

    const subBoxes = [];
    let curX = 0, curY = 0, startX = 0, startY = 0;
    let curBox = null;
    const pushPoint = (x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (!curBox) {
        curBox = { minX: x, minY: y, maxX: x, maxY: y };
      } else {
        if (x < curBox.minX) curBox.minX = x;
        if (x > curBox.maxX) curBox.maxX = x;
        if (y < curBox.minY) curBox.minY = y;
        if (y > curBox.maxY) curBox.maxY = y;
      }
    };
    const flushBox = () => {
      if (curBox && curBox.maxY >= curBox.minY) subBoxes.push(curBox);
      curBox = null;
    };

    let i = 0;
    let cmd = '';
    while (i < tokens.length) {
      if (/^[MLHVCSQTAZmlhvcsqtaz]$/.test(tokens[i])) {
        cmd = tokens[i++];
        if (cmd === 'Z' || cmd === 'z') {
          curX = startX;
          curY = startY;
          flushBox();
          continue;
        }
      }
      if (!cmd) { i++; continue; }
      const isRel = cmd >= 'a' && cmd <= 'z';
      const up = cmd.toUpperCase();
      if (up === 'M') {
        if (i + 1 >= tokens.length) break;
        flushBox();
        const nx = parseFloat(tokens[i++]);
        const ny = parseFloat(tokens[i++]);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) break;
        curX = isRel ? curX + nx : nx;
        curY = isRel ? curY + ny : ny;
        startX = curX;
        startY = curY;
        pushPoint(curX, curY);
        cmd = isRel ? 'l' : 'L';
      } else if (up === 'H') {
        if (i >= tokens.length) break;
        const nx = parseFloat(tokens[i++]);
        if (!Number.isFinite(nx)) break;
        curX = isRel ? curX + nx : nx;
        pushPoint(curX, curY);
      } else if (up === 'V') {
        if (i >= tokens.length) break;
        const ny = parseFloat(tokens[i++]);
        if (!Number.isFinite(ny)) break;
        curY = isRel ? curY + ny : ny;
        pushPoint(curX, curY);
      } else if (up === 'A') {
        if (i + 6 >= tokens.length) break;
        i += 5;
        const nx = parseFloat(tokens[i++]);
        const ny = parseFloat(tokens[i++]);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) break;
        curX = isRel ? curX + nx : nx;
        curY = isRel ? curY + ny : ny;
        pushPoint(curX, curY);
      } else {
        const pairCount = up === 'C' ? 3 : (up === 'S' || up === 'Q' ? 2 : 1);
        if (i + pairCount * 2 - 1 >= tokens.length) break;
        const baseX = curX, baseY = curY;
        for (let p = 0; p < pairCount; p++) {
          const nx = parseFloat(tokens[i++]);
          const ny = parseFloat(tokens[i++]);
          if (!Number.isFinite(nx) || !Number.isFinite(ny)) break;
          const ax = isRel ? baseX + nx : nx;
          const ay = isRel ? baseY + ny : ny;
          pushPoint(ax, ay);
          if (p === pairCount - 1) {
            curX = ax;
            curY = ay;
          }
        }
      }
    }
    flushBox();
    return subBoxes;
  }

  function extractSubpathBands(d) {
    const subBoxes = extractSubpathBoxes(d);
    if (subBoxes.length < 2) return [];

    // Merge overlapping Y-intervals to identify horizontal text lines
    const sorted = subBoxes.slice().sort((a, b) => a.minY - b.minY);
    const bands = [{ minY: sorted[0].minY, maxY: sorted[0].maxY, minX: sorted[0].minX, maxX: sorted[0].maxX, count: 1 }];
    for (let k = 1; k < sorted.length; k++) {
      const sb = sorted[k];
      const last = bands[bands.length - 1];
      if (sb.minY <= last.maxY) {
        if (sb.maxY > last.maxY) last.maxY = sb.maxY;
        if (sb.minX < last.minX) last.minX = sb.minX;
        if (sb.maxX > last.maxX) last.maxX = sb.maxX;
        last.count++;
      } else {
        bands.push({ minY: sb.minY, maxY: sb.maxY, minX: sb.minX, maxX: sb.maxX, count: 1 });
      }
    }
    return bands;
  }

  function estimateOutlinedFontSize(box, d) {
    if (!box || !Number.isFinite(box.height) || box.height <= 0) return 14;
    const pathD = typeof d === 'string' ? d : '';
    const mCount = (pathD.match(/[Mm]/g) || []).length;
    const rawW = Number.isFinite(box.width) && box.width > 0 ? box.width : box.height;

    let lineH = box.height;
    const bands = extractSubpathBands(pathD);
    if (bands.length >= 2) {
      const substantial = bands.filter(b => b.count >= 2 || (b.maxX - b.minX) >= rawW * 0.15);
      if (substantial.length >= 2) {
        const heights = substantial.map(b => b.maxY - b.minY).filter(h => h > 0).sort((a, b) => a - b);
        if (heights.length >= 2) {
          lineH = heights[Math.floor(heights.length / 2)];
        }
      }
    }

    const estChars = Math.max(1, rawW / Math.max(1, lineH * 0.72));
    const strokesPerChar = mCount / estChars;
    // CJK glyphs have significantly more subpaths per character than Latin/digits
    const inkRatio = strokesPerChar >= 2.2 ? 0.86 : 0.74;
    const rawSize = lineH / inkRatio;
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
    if (box.width < 28 || box.height < 22) return null;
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

  function extractSubpathEndpoints(sub) {
    if (!sub || !sub.startsWith('M')) return null;
    if (/[mlhvcsqta]/.test(sub)) return { relative: true, pts: [] };
    const tokens = sub.match(/[MLHVCSQTAZ]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
    if (!tokens || tokens.length < 4) return null;
    const pts = [];
    let cx = 0, cy = 0;
    let i = 0;
    let cmd = '';
    while (i < tokens.length) {
      if (/^[MLHVCSQTAZ]$/.test(tokens[i])) {
        cmd = tokens[i++];
        if (cmd === 'Z') continue;
      }
      if (cmd === 'H' && i < tokens.length) {
        cx = parseFloat(tokens[i++]);
        if (Number.isFinite(cx)) pts.push({ x: cx, y: cy });
      } else if (cmd === 'V' && i < tokens.length) {
        cy = parseFloat(tokens[i++]);
        if (Number.isFinite(cy)) pts.push({ x: cx, y: cy });
      } else if (cmd === 'C' && i + 5 < tokens.length) {
        i += 4;
        cx = parseFloat(tokens[i++]);
        cy = parseFloat(tokens[i++]);
        if (Number.isFinite(cx) && Number.isFinite(cy)) pts.push({ x: cx, y: cy });
      } else if ((cmd === 'Q' || cmd === 'S') && i + 3 < tokens.length) {
        i += 2;
        cx = parseFloat(tokens[i++]);
        cy = parseFloat(tokens[i++]);
        if (Number.isFinite(cx) && Number.isFinite(cy)) pts.push({ x: cx, y: cy });
      } else if (cmd === 'A' && i + 6 < tokens.length) {
        i += 5;
        cx = parseFloat(tokens[i++]);
        cy = parseFloat(tokens[i++]);
        if (Number.isFinite(cx) && Number.isFinite(cy)) pts.push({ x: cx, y: cy });
      } else if (i + 1 < tokens.length) {
        cx = parseFloat(tokens[i++]);
        cy = parseFloat(tokens[i++]);
        if (Number.isFinite(cx) && Number.isFinite(cy)) pts.push({ x: cx, y: cy });
        if (cmd === 'M') cmd = 'L';
      } else {
        break;
      }
    }
    return { relative: false, pts };
  }

  /** Determine if SVG <path> represents a single closed solid rectangle/rounded-rect frame vs chart area/wave/stroke */
  function isRectLikePath(d, box) {
    if (!d || !box || box.width <= 0 || box.height <= 0) return false;
    const subpaths = String(d).trim().split(/(?=[Mm])/).map(s => s.trim()).filter(Boolean);
    if (subpaths.length !== 1) return false;
    const sub = subpaths[0];
    if (!sub.startsWith('M')) return false;

    const tokens = sub.match(/[MLHVCSQTAZmlhvcsqtaz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
    if (!tokens || tokens.length < 4) return false;

    // Must be explicitly closed with Z/z (open curves are strokes/charts, never rects)
    const isClosed = tokens.some(t => t === 'Z' || t === 'z');
    if (!isClosed) return false;

    // Validate segment-by-segment: a rounded rect has only axis-aligned L/H/V edges and <= 4 small corner curves
    let cx = 0, cy = 0;
    let i = 0;
    let cmd = '';
    let curveCount = 0;
    const minDim = Math.min(box.width, box.height);
    const isSmallShape = box.width <= 24 && box.height <= 24;
    const maxCornerSpan = isSmallShape ? Math.min(3.5, minDim * 0.35) : Math.max(4, minDim * 0.55);
    const pts = [];
    let startX = null, startY = null;
    let horizEdges = 0;
    let vertEdges = 0;
    let hasDiagonalLine = false;

    while (i < tokens.length) {
      if (/^[MLHVCSQTAZmlhvcsqtaz]$/.test(tokens[i])) {
        cmd = tokens[i++];
        if (cmd === 'Z' || cmd === 'z') {
          if (startX !== null && startY !== null) {
            const zdx = Math.abs(startX - cx);
            const zdy = Math.abs(startY - cy);
            if (zdy <= 1.5 && zdx >= 2) horizEdges++;
            else if (zdx <= 1.5 && zdy >= 2) vertEdges++;
            cx = startX; cy = startY;
          }
          continue;
        }
      }
      const isRel = cmd === cmd.toLowerCase();
      const C = cmd.toUpperCase();
      if (C === 'H' && i < tokens.length) {
        const v = parseFloat(tokens[i++]);
        if (!Number.isFinite(v)) return false;
        const nx = isRel ? cx + v : v;
        if (Math.abs(nx - cx) >= 2) horizEdges++;
        cx = nx;
        pts.push({ x: cx, y: cy });
      } else if (C === 'V' && i < tokens.length) {
        const v = parseFloat(tokens[i++]);
        if (!Number.isFinite(v)) return false;
        const ny = isRel ? cy + v : v;
        if (Math.abs(ny - cy) >= 2) vertEdges++;
        cy = ny;
        pts.push({ x: cx, y: cy });
      } else if (C === 'C' && i + 5 < tokens.length) {
        i += 4;
        const nx = (isRel ? cx : 0) + parseFloat(tokens[i++]);
        const ny = (isRel ? cy : 0) + parseFloat(tokens[i++]);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
        curveCount++;
        if (curveCount > 4) return false;
        if (Math.abs(nx - cx) > maxCornerSpan || Math.abs(ny - cy) > maxCornerSpan) return false;
        cx = nx; cy = ny;
        if (startX === null) { startX = cx; startY = cy; }
        pts.push({ x: cx, y: cy });
      } else if ((C === 'Q' || C === 'S') && i + 3 < tokens.length) {
        i += 2;
        const nx = (isRel ? cx : 0) + parseFloat(tokens[i++]);
        const ny = (isRel ? cy : 0) + parseFloat(tokens[i++]);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
        curveCount++;
        if (curveCount > 4) return false;
        if (Math.abs(nx - cx) > maxCornerSpan || Math.abs(ny - cy) > maxCornerSpan) return false;
        cx = nx; cy = ny;
        if (startX === null) { startX = cx; startY = cy; }
        pts.push({ x: cx, y: cy });
      } else if (C === 'A' && i + 6 < tokens.length) {
        i += 5;
        const nx = (isRel ? cx : 0) + parseFloat(tokens[i++]);
        const ny = (isRel ? cy : 0) + parseFloat(tokens[i++]);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
        curveCount++;
        if (curveCount > 4) return false;
        if (Math.abs(nx - cx) > maxCornerSpan || Math.abs(ny - cy) > maxCornerSpan) return false;
        cx = nx; cy = ny;
        if (startX === null) { startX = cx; startY = cy; }
        pts.push({ x: cx, y: cy });
      } else if (i + 1 < tokens.length) {
        const nx = (isRel ? cx : 0) + parseFloat(tokens[i++]);
        const ny = (isRel ? cy : 0) + parseFloat(tokens[i++]);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return false;
        if (C === 'L') {
          const dx = Math.abs(nx - cx);
          const dy = Math.abs(ny - cy);
          if (dy <= 1.5 && dx >= 2) horizEdges++;
          else if (dx <= 1.5 && dy >= 2) vertEdges++;
          // Allow up to 4 small corner chamfers, reject diagonal chart slopes / triangles / waves / donut sectors
          if (dx > 1.5 && dy > 1.5) {
            if (isSmallShape) return false;
            hasDiagonalLine = true;
            curveCount++;
            if (curveCount > 4 || dx > maxCornerSpan || dy > maxCornerSpan) return false;
          }
        }
        cx = nx; cy = ny;
        if (startX === null) { startX = cx; startY = cy; }
        pts.push({ x: cx, y: cy });
        if (C === 'M') cmd = isRel ? 'l' : 'L';
      } else {
        break;
      }
    }

    if (pts.length < 4 || pts.length > 16) return false;
    // A rectangle/rounded-rect has 2 horizontal + 2 vertical sides, or a pill with 2 parallel straight sides + 2 semicircular ends
    const hasRectSides = (horizEdges >= 2 && vertEdges >= 2) || (curveCount >= 2 && (horizEdges >= 2 || vertEdges >= 2) && !hasDiagonalLine);
    if (!hasRectSides) return false;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let sum = 0;
    for (let j = 0; j < pts.length; j++) {
      const a = pts[j];
      const b = pts[(j + 1) % pts.length];
      if (a.x < minX) minX = a.x;
      if (a.y < minY) minY = a.y;
      if (a.x > maxX) maxX = a.x;
      if (a.y > maxY) maxY = a.y;
      sum += (a.x * b.y - b.x * a.y);
    }
    const polyW = maxX - minX;
    const polyH = maxY - minY;
    if (polyW <= 0 || polyH <= 0) return false;
    const shoelaceArea = 0.5 * Math.abs(sum);
    return (shoelaceArea / (polyW * polyH)) >= 0.72;
  }

  function resolveClipPathBox(rootSvg, clipAttr, viewport) {
    if (!clipAttr || !rootSvg) return null;
    const clipEl = queryDefByUrl(rootSvg, clipAttr);
    if (!clipEl) return null;

    let vx = 0, vy = 0, sx = 1, sy = 1;
    const vbRaw = rootSvg.getAttribute && rootSvg.getAttribute('viewBox');
    if (vbRaw && viewport && viewport.width > 0 && viewport.height > 0) {
      const nums = vbRaw.trim().split(/[\s,]+/).map(Number);
      if (nums.length === 4 && nums[2] > 0 && nums[3] > 0) {
        vx = nums[0];
        vy = nums[1];
        sx = viewport.width / nums[2];
        sy = viewport.height / nums[3];
      }
    }

    const boxes = [];
    for (const ch of Array.from(clipEl.children || [])) {
      const ct = ch.tagName ? ch.tagName.toLowerCase() : '';
      if (ct === 'rect') {
        const w = parseFloat(ch.getAttribute('width') || '0');
        const h = parseFloat(ch.getAttribute('height') || '0');
        if (w > 0 && h > 0) {
          const x = parseFloat(ch.getAttribute('x') || '0');
          const y = parseFloat(ch.getAttribute('y') || '0');
          boxes.push({
            x: round((x - vx) * sx),
            y: round((y - vy) * sy),
            width: round(w * sx),
            height: round(h * sy)
          });
        }
      } else if (ct === 'path') {
        const pd = (ch.getAttribute('d') || '').trim();
        const firstSub = pd.split(/(?=[Mm])/).map(s => s.trim()).find(Boolean);
        const pb = getSubpathBounds(firstSub);
        if (pb && pb.maxX > pb.minX && pb.maxY > pb.minY) {
          boxes.push({
            x: round((pb.minX - vx) * sx),
            y: round((pb.minY - vy) * sy),
            width: round((pb.maxX - pb.minX) * sx),
            height: round((pb.maxY - pb.minY) * sy)
          });
        }
      } else if (ct === 'circle') {
        const cx = parseFloat(ch.getAttribute('cx') || '0');
        const cy = parseFloat(ch.getAttribute('cy') || '0');
        const r = parseFloat(ch.getAttribute('r') || '0');
        if (r > 0) {
          boxes.push({
            x: round((cx - r - vx) * sx),
            y: round((cy - r - vy) * sy),
            width: round(2 * r * sx),
            height: round(2 * r * sy)
          });
        }
      } else if (ct === 'ellipse') {
        const cx = parseFloat(ch.getAttribute('cx') || '0');
        const cy = parseFloat(ch.getAttribute('cy') || '0');
        const rx = parseFloat(ch.getAttribute('rx') || '0');
        const ry = parseFloat(ch.getAttribute('ry') || '0');
        if (rx > 0 && ry > 0) {
          boxes.push({
            x: round((cx - rx - vx) * sx),
            y: round((cy - ry - vy) * sy),
            width: round(2 * rx * sx),
            height: round(2 * ry * sy)
          });
        }
      }
    }
    if (boxes.length === 0) return null;
    return unionBox(boxes);
  }

  function isOutlinedTextPath(d, box) {
    if (!d || box.height < 7 || box.height > 54) return false;
    const mCount = (d.match(/[Mm]/g) || []).length;
    const hasQ = /[Qq]/.test(d);
    const aspect = box.width / Math.max(1, box.height);
    if (mCount < 3 || (!hasQ && aspect < 1.6)) return false;

    // Exclude compact badge/circle icons (e.g. warning "!" or close "x" inside a circle/rect)
    if (aspect < 1.45 && mCount <= 5) {
      const subBoxes = extractSubpathBoxes(d);
      if (subBoxes.length >= 2) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const sb of subBoxes) {
          if (sb.minX < minX) minX = sb.minX;
          if (sb.minY < minY) minY = sb.minY;
          if (sb.maxX > maxX) maxX = sb.maxX;
          if (sb.maxY > maxY) maxY = sb.maxY;
        }
        const totalW = Math.max(1, maxX - minX);
        const totalH = Math.max(1, maxY - minY);
        const outer = subBoxes.find(sb => (sb.maxX - sb.minX) >= totalW * 0.85 && (sb.maxY - sb.minY) >= totalH * 0.85);
        if (outer && subBoxes.every(sb => sb === outer || (
          sb.minX >= outer.minX - 1 && sb.maxX <= outer.maxX + 1 &&
          sb.minY >= outer.minY - 1 && sb.maxY <= outer.maxY + 1
        ))) {
          return false;
        }
      }
    }
    return true;
  }

  function expandUseElements(rootSvg) {
    const doc = rootSvg.ownerDocument;
    const copyAttrs = ['id', 'data-name', 'fill', 'stroke', 'stroke-width', 'stroke-opacity', 'fill-opacity', 'opacity', 'style', 'class', 'clip-path', 'filter', 'mask', 'color'];
    for (let pass = 0; pass < 5; pass++) {
      const uses = Array.from(rootSvg.querySelectorAll('use'));
      if (uses.length === 0) break;
      let replacedAny = false;
      for (const useEl of uses) {
        if (!useEl.parentNode) continue;
        const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href');
        if (!href || !href.startsWith('#')) continue;
        const targetId = href.slice(1);
        let target = null;
        try {
          const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(targetId) : targetId.replace(/"/g, '\\"');
          target = rootSvg.querySelector('#' + esc) || rootSvg.querySelector(`[id="${esc}"]`);
        } catch (_) { }
        if (!target) continue;

        const g = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
        for (const attr of copyAttrs) {
          const val = useEl.getAttribute(attr);
          if (val !== null && val !== '') g.setAttribute(attr, val);
        }

        const x = parseFloat(useEl.getAttribute('x') || '0');
        const y = parseFloat(useEl.getAttribute('y') || '0');
        const extraTr = useEl.getAttribute('transform') || '';
        const trParts = [];
        if (extraTr) trParts.push(extraTr);
        if (x || y) trParts.push(`translate(${x}, ${y})`);

        if (target.tagName && target.tagName.toLowerCase() === 'symbol') {
          const vbRaw = target.getAttribute('viewBox');
          const useW = parseFloat(useEl.getAttribute('width') || '0');
          const useH = parseFloat(useEl.getAttribute('height') || '0');
          if (vbRaw && useW > 0 && useH > 0) {
            const vb = vbRaw.trim().split(/[\s,]+/).map(Number);
            if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
              const sx = useW / vb[2];
              const sy = useH / vb[3];
              trParts.push(`scale(${sx}, ${sy})`);
              if (vb[0] || vb[1]) trParts.push(`translate(${-vb[0]}, ${-vb[1]})`);
            }
          }
          for (const symChild of Array.from(target.children || [])) {
            const c = symChild.cloneNode(true);
            if (c.removeAttribute) c.removeAttribute('id');
            g.appendChild(c);
          }
        } else {
          const clone = target.cloneNode(true);
          if (clone.removeAttribute) clone.removeAttribute('id');
          g.appendChild(clone);
        }

        if (trParts.length > 0) g.setAttribute('transform', trParts.join(' '));
        useEl.parentNode.replaceChild(g, useEl);
        replacedAny = true;
      }
      if (!replacedAny) break;
    }
  }

  function serializeSvgFragment(el, rootSvg, inheritedOpacity = 1, rootRect = null) {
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
    // Preserve presentation attributes inherited from ancestor <g>/<svg> (e.g. <g fill="white"> or <svg fill="none">)
    try {
      const elCs = getComputedStyleSafe(el, rootSvg);
      if (elCs) {
        if (!clone.hasAttribute('fill') && elCs.fill && elCs.fill !== 'rgb(0, 0, 0)') {
          clone.setAttribute('fill', elCs.fill);
        }
        if (!clone.hasAttribute('stroke') && elCs.stroke && elCs.stroke !== 'none') {
          clone.setAttribute('stroke', elCs.stroke);
        }
        if (!clone.hasAttribute('stroke-width') && elCs.stroke && elCs.stroke !== 'none' && elCs.strokeWidth) {
          clone.setAttribute('stroke-width', elCs.strokeWidth);
        }
      }
    } catch (_) { }
    try {
      if (typeof el.getScreenCTM === 'function') {
        const elCtm = el.getScreenCTM();
        if (elCtm && rootRect) {
          clone.setAttribute('transform', `matrix(${elCtm.a} ${elCtm.b} ${elCtm.c} ${elCtm.d} ${elCtm.e - rootRect.left} ${elCtm.f - rootRect.top})`);
        } else if (elCtm && typeof rootSvg.getScreenCTM === 'function') {
          const rootCtm = rootSvg.getScreenCTM();
          if (rootCtm) {
            const m = rootCtm.inverse().multiply(elCtm);
            clone.setAttribute('transform', `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`);
          }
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
    const defPieces = [];
    if (rootSvg) {
      try {
        const styleEls = Array.from(rootSvg.querySelectorAll('style') || []);
        for (const stEl of styleEls) {
          if (Serializer) defPieces.push(new Serializer().serializeToString(stEl));
        }
      } catch (_) { }
    }
    if (refIds.size > 0 && rootSvg) {
      for (const id of refIds) {
        try {
          const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
          const defEl = rootSvg.querySelector('#' + esc) || rootSvg.querySelector(`[id="${esc}"]`);
          if (defEl && defEl.tagName.toLowerCase() !== 'clippath') {
            defPieces.push(Serializer ? new Serializer().serializeToString(defEl) : defEl.outerHTML || '');
          }
        } catch (_) { }
      }
    }
    if (defPieces.length > 0) defsXml = `<defs>${defPieces.join('')}</defs>`;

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

  function getComputedStyleSafe(el, fallbackRoot = null) {
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      return window.getComputedStyle(el);
    }
    const view = el.ownerDocument?.defaultView || fallbackRoot?.ownerDocument?.defaultView;
    if (view && typeof view.getComputedStyle === 'function') {
      return view.getComputedStyle(el);
    }
    return {};
  }

  function getElementOwnOpacity(el, cs) {
    const attrOp = el.getAttribute && el.getAttribute('opacity');
    if (attrOp !== null && attrOp !== undefined && attrOp !== '') {
      const n = parseFloat(attrOp);
      if (Number.isFinite(n)) return n;
    }
    if (cs && cs.opacity !== undefined && cs.opacity !== '') {
      const n = parseFloat(cs.opacity);
      if (Number.isFinite(n)) return n;
    }
    const styleAttr = el.getAttribute && el.getAttribute('style');
    if (styleAttr) {
      const m = String(styleAttr).match(/(?:^|;)\s*opacity\s*:\s*([\d.]+)/i);
      if (m) {
        const n = parseFloat(m[1]);
        if (Number.isFinite(n)) return n;
      }
    }
    return 1;
  }

  function collectLeafTextSpans(node) {
    const out = [];
    for (const ch of Array.from(node.children || [])) {
      const t = ch.tagName ? ch.tagName.toLowerCase() : '';
      if (t === 'tspan' || t === 'textpath' || t === 'a') {
        const innerSpans = Array.from(ch.children || []).filter(c => {
          const ct = c.tagName ? c.tagName.toLowerCase() : '';
          return ct === 'tspan' || ct === 'textpath' || ct === 'a';
        });
        if (innerSpans.length > 0) {
          out.push(...collectLeafTextSpans(ch));
        } else {
          out.push(ch);
        }
      }
    }
    return out;
  }

  function parseSvgOffsetPx(raw, fontSize = 14) {
    if (raw === null || raw === undefined || raw === '') return null;
    const s = String(raw).trim();
    const n = parseFloat(s);
    if (!Number.isFinite(n)) return null;
    if (s.endsWith('em')) return n * fontSize;
    return n;
  }

  function mapTextAnchorToAlign(anchor) {
    const a = String(anchor || '').toLowerCase();
    if (a === 'middle' || a === 'center') return 'center';
    if (a === 'end' || a === 'right') return 'right';
    return undefined;
  }

  function getCssFontScale(el, rootSvg) {
    try {
      if (typeof el.getScreenCTM === 'function') {
        const m = el.getScreenCTM();
        if (m) {
          const sy = Math.hypot(m.c, m.d);
          if (Number.isFinite(sy) && sy > 0.01) return sy;
        }
      }
      const vbRaw = rootSvg && rootSvg.getAttribute && rootSvg.getAttribute('viewBox');
      if (vbRaw && rootSvg.getBoundingClientRect) {
        const vb = vbRaw.trim().split(/[\s,]+/).map(Number);
        const rr = rootSvg.getBoundingClientRect();
        if (vb.length === 4 && vb[3] > 0 && rr.height > 0) {
          return rr.height / vb[3];
        }
      }
    } catch (_) { }
    return 1;
  }

  function extractTextWithTspans(el, cs, rootSvg, assets, inheritedCtx) {
    const tspans = collectLeafTextSpans(el);
    const fontScale = getCssFontScale(el, rootSvg);
    const baseFill = resolveFillPaint(el, cs, rootSvg, assets) || { type: 'solid', color: { value: '#FFFFFF' } };
    const rawFs = parseFloat(el.getAttribute('font-size') || cs.fontSize || '14');
    const baseFontSize = round((Number.isFinite(rawFs) ? rawFs : 14) * fontScale, 1);
    const fwRaw = el.getAttribute('font-weight') || cs.fontWeight || '400';
    const baseFw = Number.isFinite(parseInt(fwRaw, 10)) ? parseInt(fwRaw, 10) : (fwRaw === 'bold' ? 700 : 400);
    const baseFontFamily = (el.getAttribute('font-family') || cs.fontFamily || '')
      ? (el.getAttribute('font-family') || cs.fontFamily).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
      : undefined;
    const textAlign = mapTextAnchorToAlign(el.getAttribute('text-anchor') || cs.textAnchor);
    const letterSpacingRaw = el.getAttribute('letter-spacing') || (cs.letterSpacing && cs.letterSpacing !== 'normal' ? cs.letterSpacing : '');
    const letterSpacing = letterSpacingRaw ? round(parseFloat(letterSpacingRaw) * fontScale, 2) : 0;
    const fontStyle = el.getAttribute('font-style') || cs.fontStyle;
    const textDecoration = el.getAttribute('text-decoration') || cs.textDecoration;

    let explicitLineHeight;
    const rawLh = el.getAttribute('line-height') || (cs.lineHeight && cs.lineHeight !== 'normal' ? cs.lineHeight : '');
    if (rawLh) {
      const lhStr = String(rawLh).trim();
      const parsedLh = parseFloat(lhStr);
      if (Number.isFinite(parsedLh) && parsedLh > 0) {
        const lhPx = lhStr.endsWith('px') || lhStr.endsWith('pt')
          ? parsedLh * fontScale
          : (lhStr.endsWith('em') || parsedLh <= 4 ? parsedLh * baseFontSize : parsedLh * fontScale);
        if (lhPx >= baseFontSize * 0.9) {
          explicitLineHeight = { value: round(lhPx, 1), unit: 'px' };
        }
      }
    }

    const extraBaseStyle = {
      ...(textAlign ? { textAlign } : {}),
      ...(Number.isFinite(letterSpacing) && letterSpacing !== 0 ? { letterSpacing } : {}),
      ...(fontStyle && fontStyle !== 'normal' ? { fontStyle } : {}),
      ...(textDecoration && !String(textDecoration).startsWith('none') ? { textDecoration } : {})
    };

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
          ...(explicitLineHeight ? { lineHeight: explicitLineHeight } : {}),
          fontVariantNumeric: isNumeric ? 'tabular-nums' : 'normal',
          ...extraBaseStyle,
          fill: baseFill
        }
      };
    }

    const spans = [];
    let prevY = el.getAttribute('y') ? parseFloat(el.getAttribute('y')) : null;
    let combinedContent = '';
    const lineSteps = [];

    for (let idx = 0; idx < tspans.length; idx++) {
      const ts = tspans[idx];
      const tsCs = getComputedStyleSafe(ts, rootSvg);
      let partText = ts.textContent || '';
      if (!partText) continue;

      const tsY = ts.getAttribute('y') !== null ? parseFloat(ts.getAttribute('y')) : null;
      const tsDy = parseSvgOffsetPx(ts.getAttribute('dy'), rawFs || 14) || 0;
      const needsNewline = idx > 0 && ((tsY !== null && prevY !== null && tsY > prevY + 2) || tsDy > 2);
      if (needsNewline) {
        const step = (tsY !== null && prevY !== null && tsY > prevY + 2) ? (tsY - prevY) : tsDy;
        if (step > 0) lineSteps.push(step * fontScale);
      }
      if (tsY !== null) prevY = tsY;
      if (needsNewline) {
        partText = '\n' + partText;
      }

      const styleOverride = {};
      const tsFill = ts.getAttribute('fill') ? resolveFillPaint(ts, tsCs, rootSvg, assets) : null;
      if (tsFill) styleOverride.fill = tsFill;

      const tsFs = ts.getAttribute('font-size');
      if (tsFs) {
        const tsScale = getCssFontScale(ts, rootSvg);
        styleOverride.fontSize = round(parseFloat(tsFs) * tsScale, 1);
      }

      const tsFw = ts.getAttribute('font-weight');
      if (tsFw) {
        const fw = parseInt(tsFw, 10);
        styleOverride.fontWeight = Number.isFinite(fw) ? fw : (tsFw === 'bold' ? 700 : 400);
      }

      const tsFontStyle = ts.getAttribute('font-style') || tsCs.fontStyle;
      if (tsFontStyle && tsFontStyle !== 'normal') styleOverride.fontStyle = tsFontStyle;

      const tsDeco = ts.getAttribute('text-decoration') || tsCs.textDecoration;
      if (tsDeco && !String(tsDeco).startsWith('none')) styleOverride.textDecoration = tsDeco;

      spans.push({
        content: partText,
        ...(Object.keys(styleOverride).length > 0 ? { styleOverride } : {})
      });
      combinedContent += partText;
    }

    const trimmed = combinedContent.trim();
    if (!trimmed) return null;

    if (!explicitLineHeight && lineSteps.length > 0) {
      const sortedSteps = [...lineSteps].sort((a, b) => a - b);
      const medianStep = sortedSteps[Math.floor(sortedSteps.length / 2)];
      if (medianStep >= baseFontSize * 0.9) {
        explicitLineHeight = { value: round(medianStep, 1), unit: 'px' };
      }
    }

    return {
      content: trimmed,
      spans: spans.length > 1 || spans.some(s => s.styleOverride) ? spans : undefined,
      style: {
        ...(baseFontFamily && baseFontFamily.length ? { fontFamily: baseFontFamily } : {}),
        fontSize: baseFontSize,
        fontWeight: baseFw,
        ...(explicitLineHeight ? { lineHeight: explicitLineHeight } : {}),
        fontVariantNumeric: /^[\d:.,°%\s+-]+$/.test(trimmed) ? 'tabular-nums' : 'normal',
        ...extraBaseStyle,
        fill: baseFill
      }
    };
  }

  function isPolygonRectLike(el, box) {
    const rawPts = (el.getAttribute('points') || '').trim();
    if (!rawPts || !box || box.width <= 0 || box.height <= 0) return false;
    const nums = rawPts.split(/[\s,]+/).map(Number).filter(Number.isFinite);
    if (nums.length < 8 || nums.length % 2 !== 0) return false;
    const pts = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < nums.length; i += 2) {
      const x = nums[i], y = nums[i + 1];
      pts.push({ x, y });
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    const pw = maxX - minX, ph = maxY - minY;
    if (pw <= 0 || ph <= 0) return false;
    let sum = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      sum += a.x * b.y - b.x * a.y;
    }
    return (0.5 * Math.abs(sum)) / (pw * ph) >= 0.85;
  }

  function extractExplicitTextMetadata(el) {
    const dt = el.getAttribute && (el.getAttribute('data-text') || el.getAttribute('aria-label'));
    if (dt && dt.trim()) return dt.trim();
    const titleEl = Array.from(el.children || []).find(c => c.tagName && c.tagName.toLowerCase() === 'title');
    if (titleEl && titleEl.textContent && titleEl.textContent.trim()) return titleEl.textContent.trim();
    return null;
  }

  /** Detect multi-<path> outlined text <g> (e.g. Figma per-glyph exported text) without stealing overlapping vector icons */
  function isOutlinedTextGroup(el, box, getBoxFn) {
    if (!box || box.height < 8 || box.height > 56 || box.width < 12) return false;
    if (el.getAttribute('clip-path')) return false;
    const layerName = el.getAttribute('id') || el.getAttribute('data-name') || '';
    if (layerName && (ICON_NAME_RE.test(layerName) || INTERACTIVE_OR_CONTAINER_RE.test(layerName))) return false;
    const children = Array.from(el.children || []).filter(c => !IGNORE_TAGS.has((c.tagName || '').toLowerCase()));
    if (children.length < 2 || children.length > 36) return false;
    if (!children.every(c => (c.tagName || '').toLowerCase() === 'path')) return false;

    const cBoxes = children.map(c => (getBoxFn ? getBoxFn(c) : box));
    if (cBoxes.some(b => b.width < 1 || b.height < 4 || b.height > 54)) return false;

    // Sort along X and ensure characters do not heavily overlap horizontally (unlike concentric multi-path icons)
    const sorted = [...cBoxes].sort((a, b) => a.x - b.x);
    let maxHorizOverlapRatio = 0;
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      const overlapX = Math.min(prev.x + prev.width, cur.x + cur.width) - Math.max(prev.x, cur.x);
      const minW = Math.max(1, Math.min(prev.width, cur.width));
      maxHorizOverlapRatio = Math.max(maxHorizOverlapRatio, overlapX / minW);
    }
    if (maxHorizOverlapRatio > 0.35) return false;

    // Split multi-scale text groups (e.g. large "4.2" + small "nm" or "12.8" + "kn") so each scale keeps its own fontSize/weight
    const significantH = sorted.filter(b => b.height >= 7).map(b => b.height);
    if (significantH.length >= 2) {
      const maxH = Math.max(...significantH);
      const minH = Math.min(...significantH);
      if (maxH / minH >= 1.35) {
        for (let k = 1; k < sorted.length; k++) {
          const gap = sorted[k].x - (sorted[k - 1].x + sorted[k - 1].width);
          if (gap >= maxH * 0.16) {
            const leftMax = Math.max(...sorted.slice(0, k).map(b => b.height));
            const rightMax = Math.max(...sorted.slice(k).map(b => b.height));
            if (leftMax / Math.max(1, rightMax) >= 1.35 || rightMax / Math.max(1, leftMax) >= 1.35) {
              return false;
            }
          }
        }
      }
    }

    const sameBand = Math.max(...cBoxes.map(b => b.y + b.height)) - Math.min(...cBoxes.map(b => b.y)) <= 56;
    const totalM = children.reduce((acc, c) => acc + ((c.getAttribute('d') || '').match(/[Mm]/g) || []).length, 0);
    return sameBand && (totalM >= 3 || (children.length >= 2 && box.width >= box.height * 1.15));
  }

  function isCompactVectorGroup(el, box, layerName, getBoxFn, viewport = null) {
    if (box.width <= 0 || box.height <= 0) return false;
    if ((box.width <= 3 && box.height >= 24) || (box.height <= 3 && box.width >= 24)) return false;
    const isSmall = box.width <= 64 && box.height <= 64;
    const isIllustration =
      !isSmall &&
      box.width <= 240 &&
      box.height <= 240 &&
      (!viewport || (box.width < viewport.width * 0.6 && box.height < viewport.height * 0.7));
    if (!isSmall && !isIllustration) return false;
    if (layerName && INTERACTIVE_OR_CONTAINER_RE.test(layerName)) return false;
    if (isSmall && layerName && ICON_NAME_RE.test(layerName)) return true;

    const descendants = Array.from(el.querySelectorAll('*'));
    const hasText = descendants.some(d => d.tagName.toLowerCase() === 'text' || d.tagName.toLowerCase() === 'foreignobject');
    if (hasText) return false;

    let curvedOrPolygonCount = 0;
    for (const d of descendants) {
      const dt = d.tagName.toLowerCase();
      if (dt === 'path') {
        const pb = getBoxFn ? getBoxFn(d) : box;
        const dAttr = d.getAttribute('d') || '';
        if (isOutlinedTextPath(dAttr, pb)) return false;
        if (!isRectLikePath(dAttr, pb)) curvedOrPolygonCount++;
      } else if (dt === 'ellipse' || dt === 'circle' || dt === 'polygon' || dt === 'polyline') {
        curvedOrPolygonCount++;
      } else if (isSmall && dt === 'rect') {
        const rb = getBoxFn ? getBoxFn(d) : { width: parseFloat(d.getAttribute('width') || '0'), height: parseFloat(d.getAttribute('height') || '0') };
        if (rb.width >= 24 && rb.height >= 16) return false;
      }
    }

    const primitives = descendants.filter(d => !IGNORE_TAGS.has(d.tagName.toLowerCase()) && d.tagName.toLowerCase() !== 'g');
    const nonRectCount = primitives.filter(d => d.tagName.toLowerCase() !== 'rect').length;

    if (isSmall) {
      if (el.getAttribute('clip-path') || el.getAttribute('mask')) return true;
      return primitives.length >= 1 && nonRectCount >= 1;
    }

    // Multi-layer vector illustration (e.g. 3D battery/device graphic up to 240x240)
    if ((el.getAttribute('clip-path') || el.getAttribute('mask')) && curvedOrPolygonCount >= 2) return true;
    return curvedOrPolygonCount >= 3 && primitives.length >= 4;
  }

  /** Detect data-visualization / chart <g> via axis ticks, gridlines, bars, or wavy curve paths */
  function detectChartGroup(el, box, layerName, getBoxFn, rootSvg, viewport) {
    if (!el || box.width < 160 || box.height < 90) return null;
    if (viewport && box.width >= viewport.width * 0.92 && box.height >= viewport.height * 0.85) return null;

    const descendants = Array.from(el.querySelectorAll('*'));
    if (descendants.length < 8) return null;
    if (descendants.some(d => d.tagName.toLowerCase() === 'foreignobject')) return null;

    let gridLines = 0;
    let wavyCurves = 0;
    const dataBars = [];
    const bottomAxisCandidates = [];
    const leftAxisCandidates = [];
    const seriesColors = new Set();
    const axisLabels = [];

    for (const d of descendants) {
      const dt = d.tagName.toLowerCase();
      if (IGNORE_TAGS.has(dt) || dt === 'g') continue;
      const pb = getBoxFn ? getBoxFn(d) : { x: 0, y: 0, width: 0, height: 0 };
      if (pb.width <= 0 && pb.height <= 0) continue;

      if (dt === 'text') {
        const txt = (d.textContent || '').trim();
        if (txt && axisLabels.length < 16) axisLabels.push(txt);
      }

      const isThinLine = (pb.width <= 2.5 && pb.height >= box.height * 0.4) || (pb.height <= 2.5 && pb.width >= box.width * 0.4);
      if (isThinLine) {
        gridLines++;
        continue;
      }

      if (dt === 'rect' || (dt === 'path' && isRectLikePath(d.getAttribute('d') || '', pb))) {
        const isDataBar = pb.width >= 4 && pb.height >= 4 && (pb.height <= 28 || pb.width <= 28) && pb.width < box.width * 0.85 && pb.height < box.height * 0.85;
        if (isDataBar) {
          dataBars.push(pb);
          const cs = getComputedStyleSafe(d, rootSvg);
          const fill = normalizeColor(d.getAttribute('fill') || cs.fill);
          if (fill && fill !== 'none' && seriesColors.size < 8) seriesColors.add(fill);
        }
      } else if (dt === 'path') {
        const pd = d.getAttribute('d') || '';
        if (pb.width >= box.width * 0.4 && pb.height >= 16 && !isRectLikePath(pd, pb) && !isOutlinedTextPath(pd, pb)) {
          wavyCurves++;
          const cs = getComputedStyleSafe(d, rootSvg);
          const stroke = normalizeColor(d.getAttribute('stroke') || cs.stroke || d.getAttribute('fill') || cs.fill);
          if (stroke && stroke !== 'none' && seriesColors.size < 8) seriesColors.add(stroke);
        }
      }

      if (pb.height <= 22 && pb.width <= 56) {
        if (pb.y >= box.y + box.height * 0.78) bottomAxisCandidates.push(pb);
        else if (pb.x <= box.x + box.width * 0.22) leftAxisCandidates.push(pb);
      }
    }

    const axisTicks = Math.max(bottomAxisCandidates.length, leftAxisCandidates.length);
    const hasDataGeometry = dataBars.length >= 4 || wavyCurves >= 1;
    const isBackdropOnly = !hasDataGeometry && gridLines >= 3 && axisTicks >= 4;
    if (!hasDataGeometry && !isBackdropOnly) return null;
    const explicitChartName = /chart|echarts|graph|trend|sparkline|histogram|bar_chart|line_chart/i.test(layerName || '');
    const isChart = isBackdropOnly ||
      (explicitChartName && (gridLines >= 2 || dataBars.length >= 4 || wavyCurves >= 1)) ||
      ((gridLines >= 3 || dataBars.length >= 8 || wavyCurves >= 1) && axisTicks >= 4);
    if (!isChart) return null;

    const chartKind = isBackdropOnly ? 'chart_backdrop' : (wavyCurves >= 1 ? 'line_area' : (dataBars.length >= 8 ? 'bar_or_stacked_bar' : 'custom_chart'));
    return {
      chartKind,
      isBackdropOnly,
      gridLines,
      dataBarsCount: dataBars.length,
      wavyCurves,
      axisTicks,
      axisLabels,
      seriesColors: Array.from(seriesColors)
    };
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

    let textIdx = 1, iconIdx = 1, imgIdx = 1, boxIdx = 1, divIdx = 1, paintOrder = 1;

    function getBBoxTransformed(el) {
      if (typeof el.getBBox !== 'function' || typeof el.getScreenCTM !== 'function') {
        return null;
      }
      try {
        const bbox = el.getBBox();
        const elCtm = el.getScreenCTM();
        if (!bbox || !elCtm || (bbox.width === 0 && bbox.height === 0)) return null;
        const pts = [
          { x: bbox.x, y: bbox.y },
          { x: bbox.x + bbox.width, y: bbox.y },
          { x: bbox.x, y: bbox.y + bbox.height },
          { x: bbox.x + bbox.width, y: bbox.y + bbox.height }
        ].map(p => ({
          x: elCtm.a * p.x + elCtm.c * p.y + elCtm.e - rootRect.left,
          y: elCtm.b * p.x + elCtm.d * p.y + elCtm.f - rootRect.top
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
        const box = getBox(el);
        const m = html.match(/backdrop-filter:\s*([^;"']+)/i);
        if (m) {
          const parsed = parseCssFilterString(m[1]);
          if (parsed.length > 0) {
            const rawId = `#blur_${backdropEffects.length + 1}`;
            backdropEffects.push({ rawId, box, backdropFilters: parsed });
            recordRaw(rawId, el, box, { backdropFilters: parsed });
          }
        }
        // Extract visible HTML <img> or text inside <foreignObject> if present
        const foImgs = Array.from(el.querySelectorAll('img'));
        for (const imgEl of foImgs) {
          const src = imgEl.getAttribute('src') || '';
          if (!src) continue;
          const imgBox = getBox(imgEl);
          if (imgBox.width < 1 || imgBox.height < 1) continue;
          const id = `img_${imgIdx++}`;
          const assetId = `img_${shortHash(src.slice(0, 200) + src.length)}`;
          if (!assets[assetId]) {
            assets[assetId] = { id: assetId, kind: 'png', content: src, intrinsicSize: { width: imgBox.width, height: imgBox.height } };
          }
          recordRaw(id, imgEl, imgBox, { kind: 'foreign_image', assetId });
          flatItems.push({
            id,
            type: 'Image',
            boundingBox: imgBox,
            media: { assetId, objectFit: 'cover' },
            ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
            _paintOrder: paintOrder++,
            _rawIds: [id],
            _groupId: inheritedCtx.groupId,
            unparsedEffects: []
          });
        }
        const rawFoText = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (rawFoText && box.width >= 2 && box.height >= 2) {
          const leafEl = Array.from(el.querySelectorAll('*')).find(c => !c.children.length && (c.textContent || '').trim()) || el;
          const leafCs = getComputedStyleSafe(leafEl, rootSvg);
          const leafBox = getBox(leafEl);
          const tBox = (leafBox.width > 0 && leafBox.height > 0) ? leafBox : box;
          const id = `T${textIdx++}`;
          const colorVal = normalizeColor(leafCs.color) || '#FFFFFF';
          const fs = round(parseFloat(leafCs.fontSize || '14')) || 14;
          const fw = parseInt(leafCs.fontWeight || '400', 10) || 400;
          recordRaw(id, leafEl, tBox, { kind: 'foreign_text', content: rawFoText });
          flatItems.push({
            id,
            type: 'Text',
            needsOcr: false,
            boundingBox: tBox,
            text: {
              content: rawFoText,
              style: {
                fontSize: fs,
                fontWeight: fw,
                fill: { type: 'solid', color: { value: colorVal } }
              }
            },
            ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
            _paintOrder: paintOrder++,
            _rawIds: [id],
            _groupId: inheritedCtx.groupId,
            unparsedEffects: []
          });
        }
        return;
      }

      const cs = getComputedStyleSafe(el, rootSvg);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return;

      const box = getBox(el);
      const rawBox = getRawBox(el);
      const layerName = el.getAttribute('id') || el.getAttribute('data-name') || undefined;

      // 1. <g> container: check single or multi-path outlined text <g> BEFORE compact vector group
      if (tag === 'g' || tag === 'svg') {
        if (tag === 'g' && !el.getAttribute('clip-path') && el.children.length === 1 && el.children[0].tagName.toLowerCase() === 'path') {
          const p = el.children[0];
          const pCs = getComputedStyleSafe(p, rootSvg);
          const pBox = getBox(p);
          const pRawBox = getRawBox(p);
          const d = p.getAttribute('d') || '';
          if (isOutlinedTextPath(d, pBox)) {
            const id = `T${textIdx++}`;
            const gOwnOp = getElementOwnOpacity(el, cs);
            const gEffOp = inheritedCtx.opacity * gOwnOp;
            const pOwnOp = getElementOwnOpacity(p, pCs);
            const pEffOp = pOwnOp * gEffOp;
            let fill = resolveFillPaint(p, pCs, rootSvg, assets, pBox) || { type: 'solid', color: { value: '#FFFFFF' } };
            if (pEffOp < 0.995) {
              fill = applyOpacityToPaint(fill, pEffOp) || fill;
            }
            const estFs = estimateOutlinedFontSize(pBox, d);
            const explicitText = extractExplicitTextMetadata(p) || extractExplicitTextMetadata(el);
            const glyphXml = serializeSvgFragment(p, rootSvg, gEffOp, rootRect);
            const glyphAssetId = explicitText ? undefined : registerSvgAsset(assets, glyphXml, pRawBox, rootSvg);
            recordRaw(id, p, pBox, { kind: 'outlined_text' });
            flatItems.push({
              id,
              name: layerName,
              type: 'Text',
              needsOcr: !explicitText,
              boundingBox: pBox,
              text: {
                content: explicitText || `[待回填文本 ${id}]`,
                ...(glyphAssetId ? { fallbackGlyphAssetId: glyphAssetId, ocrConfidence: 0 } : { ocrConfidence: 1 }),
                style: {
                  fontSize: estFs,
                  fontWeight: estFs >= 22 ? 600 : 400,
                  lineHeight: { value: round(estFs * 1.3, 1), unit: 'px' },
                  fill
                }
              },
              ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
              _paintOrder: paintOrder++,
              _rawIds: [id],
              _groupId: inheritedCtx.groupId || layerName,
              unparsedEffects: []
            });
            return;
          }
        }

        if (tag === 'g' && isOutlinedTextGroup(el, box, getBox)) {
          const id = `T${textIdx++}`;
          const firstPath = Array.from(el.children).find(c => (c.tagName || '').toLowerCase() === 'path');
          const pCs = getComputedStyleSafe(firstPath, rootSvg);
          const gOwnOp = getElementOwnOpacity(el, cs);
          const gEffOp = inheritedCtx.opacity * gOwnOp;
          let fill = resolveFillPaint(firstPath, pCs, rootSvg, assets, box) || { type: 'solid', color: { value: '#FFFFFF' } };
          if (gEffOp < 0.995) fill = applyOpacityToPaint(fill, gEffOp) || fill;
          const allD = Array.from(el.children).map(c => c.getAttribute('d') || '').join(' ');
          const estFs = estimateOutlinedFontSize(box, allD);
          const explicitText = extractExplicitTextMetadata(el);
          const glyphXml = serializeSvgFragment(el, rootSvg, gEffOp, rootRect);
          const glyphAssetId = explicitText ? undefined : registerSvgAsset(assets, glyphXml, rawBox, rootSvg);
          recordRaw(id, el, box, { kind: 'outlined_text_group' });
          flatItems.push({
            id,
            name: layerName,
            type: 'Text',
            needsOcr: !explicitText,
            boundingBox: box,
            text: {
              content: explicitText || `[待回填文本 ${id}]`,
              ...(glyphAssetId ? { fallbackGlyphAssetId: glyphAssetId, ocrConfidence: 0 } : { ocrConfidence: 1 }),
              style: {
                fontSize: estFs,
                fontWeight: estFs >= 22 ? 600 : 400,
                lineHeight: { value: round(estFs * 1.3, 1), unit: 'px' },
                fill
              }
            },
            ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
            _paintOrder: paintOrder++,
            _rawIds: [id],
            _groupId: inheritedCtx.groupId || layerName,
            unparsedEffects: []
          });
          return;
        }

        if (tag === 'g' && isCompactVectorGroup(el, box, layerName, getBox, viewport)) {
          const id = `icon_${iconIdx++}`;
          const xml = serializeSvgFragment(el, rootSvg, inheritedCtx.opacity, rootRect);
          recordRaw(id, el, box, { kind: 'vector_group', groupId: inheritedCtx.groupId });
          flatItems.push({
            id,
            name: layerName,
            type: 'Vector',
            boundingBox: box,
            ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
            _paintOrder: paintOrder++,
            _rawBox: rawBox,
            _xmlParts: [xml],
            _rawIds: [id],
            _groupId: inheritedCtx.groupId || layerName,
            unparsedEffects: []
          });
          return;
        }

        const chartInfo = tag === 'g' ? detectChartGroup(el, box, layerName, getBox, rootSvg, viewport) : null;
        if (chartInfo) {
          if (chartInfo.isBackdropOnly) {
            const id = `icon_${iconIdx++}`;
            const gOwnOp = getElementOwnOpacity(el, cs);
            const gEffOp = inheritedCtx.opacity * gOwnOp;
            const xml = serializeSvgFragment(el, rootSvg, gEffOp, rootRect);
            recordRaw(id, el, box, { kind: 'chart_backdrop', groupId: inheritedCtx.groupId });
            flatItems.push({
              id,
              name: layerName || 'ChartBackdrop',
              type: 'Vector',
              isBackdrop: true,
              boundingBox: box,
              ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
              _paintOrder: paintOrder++,
              _rawBox: rawBox,
              _xmlParts: [xml],
              _rawIds: [id],
              _groupId: inheritedCtx.groupId || layerName,
              unparsedEffects: []
            });
            return;
          }
          const id = `chart_${iconIdx++}`;
          const gOwnOp = getElementOwnOpacity(el, cs);
          const gEffOp = inheritedCtx.opacity * gOwnOp;
          const xml = serializeSvgFragment(el, rootSvg, gEffOp, rootRect);
          const standaloneSvg = wrapStandaloneSvg([xml], rawBox, rootSvg);
          const assetId = registerSvgAsset(assets, standaloneSvg, rawBox, rootSvg);
          recordRaw(id, el, box, { kind: 'chart_canvas', groupId: inheritedCtx.groupId, chartKind: chartInfo.chartKind });
          flatItems.push({
            id,
            name: layerName || 'ChartCanvas',
            type: 'Canvas',
            boundingBox: box,
            assetId,
            chartMeta: {
              chartKind: chartInfo.chartKind,
              axisTicks: chartInfo.axisTicks,
              dataBarsCount: chartInfo.dataBarsCount,
              wavyCurves: chartInfo.wavyCurves,
              axisLabels: chartInfo.axisLabels,
              seriesColors: chartInfo.seriesColors
            },
            canvasHint: `数据图表区域（${chartInfo.chartKind}），预览保留原始 SVG 绘制层序；AI 实现时请使用原生 Canvas / ECharts / 图表组件按 chartMeta 还原动态图表，禁止逐路径硬编码。`,
            ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
            _paintOrder: paintOrder++,
            _rawBox: rawBox,
            _rawIds: [id],
            _groupId: inheritedCtx.groupId || layerName,
            unparsedEffects: []
          });
          return;
        }

        // Masked non-text graphic <g> (e.g. alpha-masked donut/pie chart rings > 64px) -> atomic Vector
        const gMaskOnly = tag === 'g' && Boolean(el.getAttribute('mask'));
        const isRootSizedGroup = viewport && box.width >= viewport.width * 0.85 && box.height >= viewport.height * 0.80;
        if (gMaskOnly && !isRootSizedGroup && box.width > 0 && box.height > 0 && box.width <= 320 && box.height <= 320) {
          const desc = Array.from(el.querySelectorAll('*'));
          const hasTextInside = desc.some(d => {
            const dt = d.tagName.toLowerCase();
            if (dt === 'text' || dt === 'foreignobject') return true;
            if (dt === 'g') {
              const db = getBox(d);
              return isOutlinedTextGroup(d, db, getBox);
            }
            return false;
          });
          if (!hasTextInside) {
            const id = `icon_${iconIdx++}`;
            const gOwnOp = getElementOwnOpacity(el, cs);
            const gEffOp = inheritedCtx.opacity * gOwnOp;
            const xml = serializeSvgFragment(el, rootSvg, gEffOp, rootRect);
            recordRaw(id, el, box, { kind: 'masked_or_clipped_vector', groupId: inheritedCtx.groupId });
            flatItems.push({
              id,
              name: layerName,
              type: 'Vector',
              boundingBox: box,
              ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
              _paintOrder: paintOrder++,
              _rawBox: rawBox,
              _xmlParts: [xml],
              _rawIds: [id],
              _groupId: inheritedCtx.groupId || layerName,
              unparsedEffects: []
            });
            return;
          }
        }

        // Compute inherited context for children
        const ownOp = getElementOwnOpacity(el, cs);
        const nextOpacity = inheritedCtx.opacity * ownOp;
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
        let nextClipBox = inheritedCtx.clipBox;
        if (clipAttr && box.width > 0 && box.height > 0) {
          const resolvedClip = resolveClipPathBox(rootSvg, clipAttr, viewport) || box;
          clipHints.push({ box: resolvedClip, layerName, clipAttr });
          nextClipBox = resolvedClip;
        }

        const nextCtx = {
          opacity: nextOpacity,
          mixBlendMode: nextBlend,
          shadows: nextShadows,
          filters: nextFilters,
          clipBox: nextClipBox,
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
        const ownOp = getElementOwnOpacity(el, cs);
        const effOp = ownOp * inheritedCtx.opacity;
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
          ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
          _paintOrder: paintOrder++,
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
          ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
          _paintOrder: paintOrder++,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      const { style, unparsedEffects } = extractFullStyle(el, cs, rootSvg, assets, { ...inheritedCtx, targetBox: box });
      const hasFill = Boolean(style && style.fills && style.fills.length > 0);
      const hasBorder = Boolean(style && style.border);
      const d = tag === 'path' ? (el.getAttribute('d') || '') : '';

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
          ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
          _paintOrder: paintOrder++,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      const dashAttr = (el.getAttribute('stroke-dasharray') || (cs && cs.strokeDasharray) || '').trim();
      const hasDashArray = Boolean(dashAttr && dashAttr !== 'none');
      const hasSelfMask = Boolean(el.getAttribute('mask'));

      // 5. Empty stroke shell (closed rect/circle/ellipse or rect-like/evenodd-ring path border only) -> merge into matching Box
      const isEvenOddRing = tag === 'path' && hasBorder && Boolean(detectEvenOddBorderRing(el, cs, box, style?.border?.all?.paint));
      const isClosedBorderShape = tag === 'rect' || tag === 'circle' || tag === 'ellipse' || (tag === 'path' && (isRectLikePath(d, box) || isEvenOddRing));
      if (!hasFill && hasBorder && !hasDashArray && !hasSelfMask && isClosedBorderShape && (box.width > 24 || box.height > 20)) {
        const rawId = `#stroke_${borderShells.length + 1}`;
        const cr = parseCornerRadius(el, box);
        borderShells.push({ rawId, box, border: style.border, borderRadius: cr, name: layerName, clipBox: inheritedCtx.clipBox, paintOrder: paintOrder++ });
        recordRaw(rawId, el, box, { kind: 'border_shell' });
        return;
      }

      // 6. <circle> / <ellipse> -> Box with full borderRadius + aspectRatio (unless dashed/masked -> Vector)
      if ((tag === 'circle' || tag === 'ellipse') && !hasDashArray && !hasSelfMask) {
        if (hasFill || hasBorder) {
          const id = `circle_${boxIdx++}`;
          const hasHeavyBlur = Boolean(style?.filters?.some(f => f.type === 'blur' && f.radius >= 10));
          recordRaw(id, el, box, { kind: 'circle_box', groupId: inheritedCtx.groupId });
          flatItems.push({
            id,
            name: layerName,
            type: 'Box',
            boundingBox: box,
            aspectRatio: box.height > 0 ? round(box.width / box.height, 3) : 1,
            style,
            ...(hasHeavyBlur ? { isDecoration: true } : {}),
            ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
            _paintOrder: paintOrder++,
            _rawIds: [id],
            _groupId: inheritedCtx.groupId,
            unparsedEffects
          });
          return;
        }
      }

      // 7. <rect> -> Box (preserve transformed <pattern> or masked rects as lossless Vector)
      if (tag === 'rect' && !hasSelfMask) {
        if (!hasFill && !hasBorder) return;
        const rawFillAttr = el.getAttribute('fill') || (cs && cs.fill) || '';
        const fillDef = rawFillAttr.includes('url(') ? queryDefByUrl(rootSvg, rawFillAttr) : null;
        if (fillDef && fillDef.tagName.toLowerCase() === 'pattern' && box.width <= 240 && box.height <= 240) {
          const useNode = fillDef.querySelector('use');
          const imgNode = fillDef.querySelector('image');
          const hasPatternOffset = Boolean(
            fillDef.getAttribute('patternTransform') ||
            (useNode && (useNode.getAttribute('transform') || useNode.getAttribute('x') || useNode.getAttribute('y'))) ||
            (imgNode && (imgNode.getAttribute('transform') || imgNode.getAttribute('x') || imgNode.getAttribute('y'))) ||
            parseFloat(fillDef.getAttribute('x') || '0') !== 0 ||
            parseFloat(fillDef.getAttribute('y') || '0') !== 0
          );
          if (hasPatternOffset) {
            const id = `icon_${iconIdx++}`;
            const xml = serializeSvgFragment(el, rootSvg, inheritedCtx.opacity, rootRect);
            recordRaw(id, el, box, { kind: 'pattern_rect_vector', groupId: inheritedCtx.groupId });
            flatItems.push({
              id,
              name: layerName,
              type: 'Vector',
              boundingBox: box,
              ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
              _paintOrder: paintOrder++,
              _rawBox: rawBox,
              _xmlParts: [xml],
              _rawIds: [id],
              _groupId: inheritedCtx.groupId,
              unparsedEffects
            });
            return;
          }
        }
        const id = `box_${boxIdx++}`;
        recordRaw(id, el, box, { kind: 'rect_box', groupId: inheritedCtx.groupId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Box',
          boundingBox: box,
          style,
          ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
          _paintOrder: paintOrder++,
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
            name: layerName,
            clipBox: inheritedCtx.clipBox,
            paintOrder: paintOrder++
          });
          recordRaw(rawId, el, box, { kind: 'border_shell' });
          return;
        }
      }

      // 8. Filled rect-like <path> or <polygon> -> Box card/button/pill
      const isSmallRectPath = box.width >= 24 && box.height >= 16 && (style?.borderRadius || hasBorder || box.width > 96 || box.height > 48);
      if (tag === 'path' && isSmallRectPath && hasFill && !isOutlinedTextPath(d, box) && isRectLikePath(d, box)) {
        const id = `card_${boxIdx++}`;
        recordRaw(id, el, box, { kind: 'path_card', groupId: inheritedCtx.groupId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Box',
          boundingBox: box,
          style,
          ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
          _paintOrder: paintOrder++,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      if (tag === 'polygon' && (hasFill || hasBorder) && box.width >= 24 && box.height >= 16 && isPolygonRectLike(el, box)) {
        const id = `card_${boxIdx++}`;
        recordRaw(id, el, box, { kind: 'polygon_box', groupId: inheritedCtx.groupId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Box',
          boundingBox: box,
          style,
          ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
          _paintOrder: paintOrder++,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      // 9. Standalone outlined text <path>
      if (tag === 'path' && isOutlinedTextPath(d, box)) {
        const hasMaskOverlay = Boolean(el.getAttribute('mask')) || (unparsedEffects && unparsedEffects.some(e => /^svgMask:/i.test(e)));
        if (hasMaskOverlay && flatItems.some(it =>
          it.type === 'Text' &&
          Math.abs(it.boundingBox.x - box.x) <= 2 &&
          Math.abs(it.boundingBox.y - box.y) <= 2 &&
          Math.abs(it.boundingBox.width - box.width) <= 2 &&
          Math.abs(it.boundingBox.height - box.height) <= 2
        )) {
          return;
        }
        const id = `T${textIdx++}`;
        const fill = (style && style.fills && style.fills[0]) || { type: 'solid', color: { value: '#FFFFFF' } };
        const estFs = estimateOutlinedFontSize(box, d);
        const explicitText = extractExplicitTextMetadata(el);
        const glyphXml = serializeSvgFragment(el, rootSvg, inheritedCtx.opacity, rootRect);
        const glyphAssetId = explicitText ? undefined : registerSvgAsset(assets, glyphXml, rawBox, rootSvg);
        recordRaw(id, el, box, { kind: 'outlined_text', groupId: inheritedCtx.groupId });
        flatItems.push({
          id,
          name: layerName,
          type: 'Text',
          needsOcr: !explicitText,
          boundingBox: box,
          text: {
            content: explicitText || `[待回填文本 ${id}]`,
            ...(glyphAssetId ? { fallbackGlyphAssetId: glyphAssetId, ocrConfidence: 0 } : { ocrConfidence: 1 }),
            style: {
              fontSize: estFs,
              fontWeight: estFs >= 22 ? 600 : 400,
              lineHeight: { value: round(estFs * 1.3, 1), unit: 'px' },
              fill
            }
          },
          ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
          _paintOrder: paintOrder++,
          _rawIds: [id],
          _groupId: inheritedCtx.groupId,
          unparsedEffects
        });
        return;
      }

      // 10. Remaining vector primitives -> Vector fragment
      const id = `icon_${iconIdx++}`;
      const isLargeOrBlurredDeco = box.width > 64 || box.height > 64 || Boolean(style?.filters?.some(f => f.type === 'blur' && f.radius >= 2));
      const isClosedFillShape = hasFill && (
        tag === 'rect' || tag === 'circle' || tag === 'ellipse' ||
        (tag === 'path' && isRectLikePath(d, box)) ||
        (tag === 'polygon' && isPolygonRectLike(el, box))
      );
      recordRaw(id, el, box, { kind: 'vector_fragment', groupId: inheritedCtx.groupId });
      flatItems.push({
        id,
        name: layerName,
        type: 'Vector',
        boundingBox: box,
        ...(style && (isClosedFillShape || hasFill) ? { style } : {}),
        ...(isClosedFillShape ? { _isClosedFillShape: true } : {}),
        ...(isLargeOrBlurredDeco ? { isDecoration: true } : {}),
        ...(inheritedCtx.clipBox ? { _clipBox: inheritedCtx.clipBox } : {}),
        _paintOrder: paintOrder++,
        _rawBox: rawBox,
        _xmlParts: [serializeSvgFragment(el, rootSvg, inheritedCtx.opacity, rootRect)],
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
          ...(shell.clipBox ? { _clipBox: shell.clipBox } : {}),
          _paintOrder: shell.paintOrder || paintOrder++,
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

    // Propagate clipsContent onto matching Box containers, or synthesize a clipped Box if children share that clip without a surface rect
    for (const ch of clipHints) {
      const target = boxes.find(b => boxesMatch(b.boundingBox, ch.box, 4));
      if (target) {
        target.clipsContent = true;
      } else {
        const clippedKids = dedupedItems.filter(it => it._clipBox && boxesMatch(it._clipBox, ch.box, 4));
        if (clippedKids.length >= 2) {
          const id = `clip_box_${boxIdx++}`;
          const synBox = {
            id,
            name: ch.layerName || undefined,
            type: 'Box',
            boundingBox: ch.box,
            clipsContent: true,
            _paintOrder: Math.min(...clippedKids.map(k => k._paintOrder || 999999)) - 0.5,
            _rawIds: [id],
            unparsedEffects: []
          };
          dedupedItems.push(synBox);
          boxes.push(synBox);
        }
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
        let changed = !a.isDecoration;
        while (changed) {
          changed = false;
          for (let j = i + 1; j < dedupedItems.length; j++) {
            if (consumed.has(j)) continue;
            const b = dedupedItems[j];
            if (b.type !== 'Vector' || b.isDecoration) continue;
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
          ...(a.style ? { style: a.style } : {}),
          ...(a._isClosedFillShape ? { _isClosedFillShape: true } : {}),
          ...(a.isDecoration ? { isDecoration: true } : {}),
          ...(a._clipBox ? { _clipBox: a._clipBox } : {}),
          _paintOrder: a._paintOrder,
          media: { assetId },
          _rawIds: group.flatMap(g => g._rawIds),
          _groupId: a._groupId,
          unparsedEffects: group.flatMap(g => g.unparsedEffects || [])
        });
      } else {
        mergedNodes.push(a);
      }
    }

    const rootCs = getComputedStyleSafe(rootSvg, rootSvg);
    const rootBgRaw = rootCs.backgroundColor || rootSvg.style?.backgroundColor || rootSvg.getAttribute('background') || '';
    const rootBgColor = normalizeColor(rootBgRaw);
    const rootBackground = rootBgColor ? [{ type: 'solid', color: { value: rootBgColor } }] : undefined;

    return { viewport, assets, flatNodes: mergedNodes, rawRegistry, ...(rootBackground ? { rootBackground } : {}) };
  }

  return {
    extractL1Scene,
    isOutlinedTextPath,
    estimateOutlinedFontSize,
    wrapStandaloneSvg,
    isRectLikePath
  };
});
