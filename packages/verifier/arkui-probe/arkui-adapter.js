(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const utils = isNode ? require('../../ir2-core/utils') : root.IR2.Utils;
  const api = factory(utils);
  if (isNode) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.ArkUiAdapter = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils) {
  const { round, normalizeColor } = Utils;

  function parseArkUnit(val) {
    if (val === undefined || val === null) return undefined;
    if (typeof val === 'number') return round(val, 2);
    const m = String(val).trim().match(/^([-\d.]+)\s*(vp|fp|px|lpx)?$/i);
    return m ? round(parseFloat(m[1]), 2) : undefined;
  }

  /** Convert ArkUI #AARRGGBB or #RRGGBB into canonical CSS color */
  function normalizeArkColor(raw) {
    if (!raw || raw === 'none' || raw === 'transparent') return undefined;
    const s = String(raw).trim();
    if (/^#[0-9a-f]{8}$/i.test(s)) {
      const a = parseInt(s.slice(1, 3), 16) / 255;
      const r = parseInt(s.slice(3, 5), 16);
      const g = parseInt(s.slice(5, 7), 16);
      const b = parseInt(s.slice(7, 9), 16);
      if (a <= 0.005) return undefined;
      return normalizeColor(`rgba(${r}, ${g}, ${b}, ${a})`);
    }
    return normalizeColor(s) || s;
  }

  function parseArkFontWeight(raw) {
    if (typeof raw === 'number') return raw;
    const s = String(raw || '').toLowerCase();
    if (s.includes('semibold')) return 600;
    if (s.includes('bold')) return 700;
    if (s.includes('medium')) return 500;
    if (s.includes('normal') || s.includes('regular')) return 400;
    const n = parseInt(s, 10);
    return Number.isFinite(n) ? n : undefined;
  }

  function parseArkBorderRadius(raw) {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'object') {
      return parseArkUnit(raw.topLeft ?? raw.topStart ?? 0);
    }
    return parseArkUnit(raw);
  }

  /**
   * Normalize raw HarmonyOS ArkUI probe bundle (IR2ArkUIProbe.ets output)
   * or uitest dumpLayout JSON fallback into standard RuntimeSnapshot.
   */
  function normalizeArkUiCapture(bundle, options = {}) {
    const nodes = {};

    if (Array.isArray(bundle?.nodes)) {
      for (const entry of bundle.nodes) {
        const irId = String(entry.irId || '').replace(/^ir_/, '');
        if (!irId) continue;
        const attrs = entry.inspectorAttrs || {};

        const style = {};
        const bg = normalizeArkColor(attrs.BackgroundColor || attrs.backgroundColor);
        if (bg) style.backgroundColor = bg;

        const fg = normalizeArkColor(attrs.FontColor || attrs.fontColor);
        if (fg) style.color = fg;

        const fs = parseArkUnit(attrs.FontSize || attrs.fontSize);
        if (fs !== undefined) style.fontSize = fs;

        const fw = parseArkFontWeight(attrs.FontWeight || attrs.fontWeight);
        if (fw !== undefined) style.fontWeight = fw;

        const br = parseArkBorderRadius(attrs.BorderRadius || attrs.borderRadius);
        if (br !== undefined) style.borderRadius = br;

        if (attrs.Opacity !== undefined) style.opacity = round(Number(attrs.Opacity), 3);

        nodes[irId] = {
          id: irId,
          type: entry.type || attrs.type || 'Unknown',
          bounds: {
            x: round(entry.bounds?.x || 0, 1),
            y: round(entry.bounds?.y || 0, 1),
            width: round(entry.bounds?.width || 0, 1),
            height: round(entry.bounds?.height || 0, 1)
          },
          visible: attrs.Visibility !== 'Visibility.None' && attrs.Visibility !== 'Visibility.Hidden',
          text: typeof attrs.Content === 'string' ? attrs.Content : (typeof attrs.content === 'string' ? attrs.content : undefined),
          style
        };
      }
    } else if (bundle && bundle.attributes) {
      // Optional uitest dumpLayout JSON tree fallback
      const rootBoundsStr = bundle.attributes.bounds || '[0,0][0,0]';
      const parseBounds = (str) => {
        const m = String(str).match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
        if (!m) return { x: 0, y: 0, width: 0, height: 0 };
        const x1 = Number(m[1]), y1 = Number(m[2]), x2 = Number(m[3]), y2 = Number(m[4]);
        return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
      };
      const rb = parseBounds(rootBoundsStr);
      const dpr = options.dpr || 3;

      function walkDump(node) {
        const a = node.attributes || {};
        const rawId = a.id || a.key || '';
        if (rawId.startsWith('ir_')) {
          const irId = rawId.slice(3);
          const b = parseBounds(a.bounds);
          nodes[irId] = {
            id: irId,
            type: a.type || 'Unknown',
            bounds: {
              x: round((b.x - rb.x) / dpr, 1),
              y: round((b.y - rb.y) / dpr, 1),
              width: round(b.width / dpr, 1),
              height: round(b.height / dpr, 1)
            },
            visible: a.visible !== 'false',
            text: a.text || undefined,
            style: {}
          };
        }
        if (Array.isArray(node.children)) node.children.forEach(walkDump);
      }
      walkDump(bundle);
    }

    return {
      platform: 'harmonyos',
      viewport: bundle?.viewport || { width: 375, height: 300 },
      scaleFactor: options.scaleFactor || 1,
      stateName: bundle?.stateName || 'default',
      nodes,
      ...(bundle?.screenshotBase64 ? { screenshotBase64: bundle.screenshotBase64 } : {})
    };
  }

  return {
    normalizeArkUiCapture,
    parseArkUnit,
    normalizeArkColor,
    parseArkFontWeight
  };
});
