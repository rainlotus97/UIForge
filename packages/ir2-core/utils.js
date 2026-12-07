(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.Utils = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function round(n, digits = 0) {
    const f = Math.pow(10, digits);
    return Math.round((Number(n) || 0) * f) / f;
  }

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  function rgbPartsToHex(r, g, b) {
    return '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
  }

  /** Parse color string into { r, g, b, a } (0-255, a: 0-1) */
  function parseColorRgba(raw) {
    if (!raw || raw === 'none' || raw === 'transparent') return null;
    const str = String(raw).trim();

    const m = str.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i);
    if (m) {
      const r = clamp(Math.round(Number(m[1])), 0, 255);
      const g = clamp(Math.round(Number(m[2])), 0, 255);
      const b = clamp(Math.round(Number(m[3])), 0, 255);
      let a = 1;
      if (m[4] !== undefined) {
        a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
      }
      return { r, g, b, a: clamp(a, 0, 1) };
    }

    if (str.startsWith('#')) {
      let hex = str.slice(1);
      if (hex.length === 3 || hex.length === 4) {
        hex = hex.split('').map(c => c + c).join('');
      }
      if (hex.length === 6 || hex.length === 8) {
        const r = parseInt(hex.slice(0, 2), 16);
        const g = parseInt(hex.slice(2, 4), 16);
        const b = parseInt(hex.slice(4, 6), 16);
        const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
        return { r, g, b, a: clamp(a, 0, 1) };
      }
    }

    const named = {
      white: { r: 255, g: 255, b: 255, a: 1 },
      black: { r: 0, g: 0, b: 0, a: 1 },
      red: { r: 255, g: 0, b: 0, a: 1 },
      green: { r: 0, g: 128, b: 0, a: 1 },
      blue: { r: 0, g: 0, b: 255, a: 1 }
    };
    if (named[str.toLowerCase()]) return named[str.toLowerCase()];

    return null;
  }

  /** Normalize #RGB / #RRGGBB / rgb() / rgba() to canonical string */
  function normalizeColor(raw, extraOpacity = 1) {
    if (!raw || raw === 'none' || raw === 'transparent') return null;
    const str = String(raw).trim();
    const mult = Number.isFinite(extraOpacity) ? extraOpacity : 1;
    const rgba = parseColorRgba(str);
    if (!rgba) return str;
    const a = clamp(rgba.a * mult, 0, 1);
    if (a <= 0.005) return null;
    if (a >= 0.995) return rgbPartsToHex(rgba.r, rgba.g, rgba.b);
    return `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${round(a, 3)})`;
  }

  /** Normalized RGBA Euclidean distance in [0, 1] */
  function colorDistance(c1, c2) {
    const p1 = parseColorRgba(c1);
    const p2 = parseColorRgba(c2);
    if (!p1 && !p2) return 0;
    if (!p1 || !p2) return 1;
    const dr = (p1.r - p2.r) / 255;
    const dg = (p1.g - p2.g) / 255;
    const db = (p1.b - p2.b) / 255;
    const da = p1.a - p2.a;
    return round(Math.sqrt((dr * dr + dg * dg + db * db + da * da) / 4), 4);
  }

  function boxesMatch(a, b, tol = 4) {
    return (
      Math.abs(a.x - b.x) <= tol &&
      Math.abs(a.y - b.y) <= tol &&
      Math.abs(a.width - b.width) <= tol &&
      Math.abs(a.height - b.height) <= tol
    );
  }

  function boxesOverlap(a, b, pad = 1) {
    return !(
      a.x + a.width + pad < b.x ||
      b.x + b.width + pad < a.x ||
      a.y + a.height + pad < b.y ||
      b.y + b.height + pad < a.y
    );
  }

  function boxContains(parent, child, tol = 3) {
    return (
      child.x >= parent.x - tol &&
      child.y >= parent.y - tol &&
      child.x + child.width <= parent.x + parent.width + tol &&
      child.y + child.height <= parent.y + parent.height + tol
    );
  }

  function unionBox(boxes) {
    if (!boxes || boxes.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
    const minX = Math.min(...boxes.map(b => b.x));
    const minY = Math.min(...boxes.map(b => b.y));
    const maxX = Math.max(...boxes.map(b => b.x + b.width));
    const maxY = Math.max(...boxes.map(b => b.y + b.height));
    return {
      x: round(minX),
      y: round(minY),
      width: round(maxX - minX),
      height: round(maxY - minY)
    };
  }

  function shortHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function escapeXml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * Prefix all internal SVG id="..." definitions and url(#...) / href="#..." references
   * so inline <svg> assets never collide in the same HTML DOM.
   */
  function namespaceSvgIds(svgXml, prefix) {
    if (!svgXml || !prefix) return svgXml;
    const ids = new Set();
    const idRegex = /\bid=["']([^"']+)["']/g;
    let m;
    while ((m = idRegex.exec(svgXml)) !== null) {
      ids.add(m[1]);
    }
    if (ids.size === 0) return svgXml;

    let out = svgXml;
    for (const id of ids) {
      const nextId = `${prefix}_${id}`;
      const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\bid=(["'])${esc}\\1`, 'g'), `id=$1${nextId}$1`);
      out = out.replace(new RegExp(`url\\((["']?)#${esc}\\1\\)`, 'g'), `url($1#${nextId}$1)`);
      out = out.replace(new RegExp(`(href|xlink:href)=(["'])#${esc}\\2`, 'g'), `$1=$2#${nextId}$2`);
    }
    return out;
  }

  return {
    deepClone,
    round,
    clamp,
    parseColorRgba,
    normalizeColor,
    colorDistance,
    boxesMatch,
    boxesOverlap,
    boxContains,
    unionBox,
    shortHash,
    escapeXml,
    namespaceSvgIds
  };
});
