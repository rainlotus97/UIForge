const test = require('node:test');
const assert = require('node:assert/strict');

const Utils = require('../packages/ir2-core/utils');
const StyleParser = require('../packages/ir2-core/style-parser');
const L1Extractor = require('../packages/ir2-core/l1-extractor');
const LayoutInfer = require('../packages/ir2-core/layout-infer');
const VlmBridge = require('../packages/ir2-core/vlm-bridge');
const Validator = require('../packages/ir2-core/validator');

function makeMockEl(tag, attrs = {}, children = [], box = { left: 0, top: 0, width: 100, height: 24 }, textContent = '') {
  const el = {
    tagName: tag,
    children,
    textContent,
    _attrs: { ...attrs },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? String(this._attrs[k]) : null; },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    removeAttribute(k) { delete this._attrs[k]; },
    getBoundingClientRect() { return { ...box }; },
    querySelectorAll(sel) {
      if (sel === 'stop') return children.filter(c => c.tagName.toLowerCase() === 'stop');
      if (sel === 'use') return [];
      if (sel === '*') return children;
      return [];
    },
    querySelector() { return null; },
    cloneNode() { return el; }
  };
  return el;
}

test('Utils.namespaceSvgIds prevents <defs> ID collisions', () => {
  const svg = '<svg><defs><linearGradient id="paint0"><stop offset="0%"/></linearGradient></defs><rect fill="url(#paint0)"/></svg>';
  const res = Utils.namespaceSvgIds(svg, 'svg_abc');
  assert.match(res, /id="svg_abc_paint0"/);
  assert.match(res, /url\(#svg_abc_paint0\)/);
  assert.doesNotMatch(res, /id="paint0"/);
});

test('StyleParser handles gradientTransform matrix and arbitrary path cornerRadius', () => {
  const stops = [
    makeMockEl('stop', { offset: '0%', 'stop-color': '#38BDF8' }),
    makeMockEl('stop', { offset: '100%', 'stop-color': '#0284C7' })
  ];
  const gradEl = makeMockEl('linearGradient', {
    x1: '0', y1: '0', x2: '1', y2: '0',
    gradientTransform: 'matrix(0 1 -1 0 1 0)'
  }, stops);

  const paint = StyleParser.parseLinearGradient(gradEl, 0.9, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(paint.type, 'linearGradient');
  assert.equal(paint.angle, 180);
  assert.equal(paint.opacity, 0.9);

  const pathEl = makeMockEl('path', { d: 'M16 28 C16 21 21 16 28 16 L300 16' });
  const cr = StyleParser.parseCornerRadius(pathEl, { x: 16, y: 16, width: 300, height: 100 });
  assert.deepEqual(cr, { topLeft: 12, topRight: 12, bottomRight: 12, bottomLeft: 12 });
});

test('L1Extractor.isOutlinedTextPath and pBox regression fix', () => {
  const d = 'M20 52 L22 52 L22 64 Z M28 52 Q32 52 32 58 Z M40 52 L44 52 L44 64 Z';
  assert.equal(L1Extractor.isOutlinedTextPath(d, { x: 20, y: 52, width: 90, height: 12 }), true);

  // Build minimal mock SVG containing standalone outlined <path>
  const pathEl = makeMockEl('path', { id: 'outlined_ts', d, fill: '#94A3B8' }, [], { left: 20, top: 52, width: 90, height: 12 });
  const rootSvg = {
    tagName: 'svg',
    children: [pathEl],
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', fill: '#94A3B8' }),
        XMLSerializer: class { serializeToString() { return '<path/>'; } }
      }
    },
    getAttribute(k) { return k === 'width' ? '375' : k === 'height' ? '200' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 375, height: 200 }; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };

  const scene = L1Extractor.extractL1Scene(rootSvg);
  const textNode = scene.flatNodes.find(n => n.type === 'Text');
  assert.ok(textNode);
  assert.equal(textNode.needsOcr, true);
  assert.ok(textNode.text.fallbackGlyphAssetId);
  assert.ok(scene.assets[textNode.text.fallbackGlyphAssetId].content.includes('overflow="visible"'));
  assert.equal(textNode.text.style.fontSize, 16);
});

test('L1Extractor.wrapStandaloneSvg preserves sub-pixel viewBox and overflow="visible"', () => {
  const xml = L1Extractor.wrapStandaloneSvg('<circle cx="31" cy="147" r="5.5"/>', { x: 25.5, y: 141.5, width: 11, height: 11 }, null, 'svg_t');
  assert.match(xml, /overflow="visible"/);
  assert.match(xml, /viewBox="25\.5 141\.5 11 11"/);
});

test('LayoutInfer produces v2.2.0 with heterogeneous gaps, overlay anchor, tokens, states & transitions', () => {
  const mockL1 = {
    viewport: { x: 0, y: 0, width: 375, height: 300 },
    assets: {},
    flatNodes: [
      { id: 'card', type: 'Box', boundingBox: { x: 0, y: 0, width: 375, height: 300 }, style: { fills: [{ type: 'solid', color: { value: '#111827' } }] } },
      { id: 'hero', type: 'Box', name: 'hero_banner', boundingBox: { x: 16, y: 16, width: 343, height: 100 }, style: { fills: [{ type: 'solid', color: { value: '#1E3A8A' } }], borderRadius: { topLeft: 12, topRight: 12, bottomRight: 12, bottomLeft: 12 } } },
      { id: 'hero_title', type: 'Text', boundingBox: { x: 32, y: 36, width: 120, height: 22 }, text: { content: '总览', style: { fontSize: 18, fontWeight: 600, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } },
      { id: 'badge_live', name: 'badge_live', type: 'Box', boundingBox: { x: 295, y: 24, width: 52, height: 22 }, style: { fills: [{ type: 'solid', color: { value: '#EF4444' } }] } },
      { id: 'badge_txt', type: 'Text', boundingBox: { x: 308, y: 27, width: 26, height: 16 }, text: { content: 'LIVE', style: { fontSize: 11, fontWeight: 600, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } },
      { id: 'lbl_sw', type: 'Text', boundingBox: { x: 16, y: 124, width: 100, height: 20 }, text: { content: '告警开关', style: { fontSize: 14, fontWeight: 500, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } },
      { id: 'switch_alerts', name: 'switch_alerts', type: 'Box', boundingBox: { x: 315, y: 122, width: 44, height: 24 }, style: { fills: [{ type: 'solid', color: { value: '#10B981' } }], borderRadius: { topLeft: 12, topRight: 12, bottomRight: 12, bottomLeft: 12 } } },
      { id: 'switch_thumb', type: 'Box', boundingBox: { x: 338, y: 125, width: 18, height: 18 }, aspectRatio: 1, style: { fills: [{ type: 'solid', color: { value: '#FFFFFF' } }], borderRadius: { topLeft: 9999, topRight: 9999, bottomRight: 9999, bottomLeft: 9999 } } },
      { id: 'sub_caption', type: 'Text', boundingBox: { x: 16, y: 150, width: 220, height: 16 }, text: { content: '紧凑说明文案', style: { fontSize: 12, fontWeight: 400, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } },
      { id: 'trigger_details', name: 'trigger_details', type: 'Box', boundingBox: { x: 16, y: 190, width: 343, height: 24 }, style: { fills: [{ type: 'solid', color: { value: '#1F2937' } }] } },
      { id: 'lbl_det', type: 'Text', boundingBox: { x: 20, y: 192, width: 100, height: 20 }, text: { content: '高级参数', style: { fontSize: 14, fontWeight: 600, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } },
      { id: 'section_details', name: 'section_details', type: 'Box', boundingBox: { x: 16, y: 222, width: 343, height: 64 }, style: { fills: [{ type: 'solid', color: { value: '#1F2937' } }] } },
      { id: 'det_1', type: 'Text', boundingBox: { x: 28, y: 234, width: 120, height: 18 }, text: { content: 'CPA：0.5', style: { fontSize: 13, fontWeight: 400, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } },
      { id: 'det_2', type: 'Text', boundingBox: { x: 28, y: 258, width: 120, height: 18 }, text: { content: 'TCPA：12', style: { fontSize: 13, fontWeight: 400, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } }
    ]
  };

  const doc = LayoutInfer.buildIR2Document(mockL1);
  assert.equal(doc.schemaVersion, '2.2.0');
  assert.ok(doc.tokens.colors.length >= 3);
  assert.ok(doc.states.some(s => s.kind === 'switch'));
  assert.ok(doc.states.some(s => s.kind === 'collapsible'));
  assert.ok(doc.transitions.length >= 2);

  // Check floating corner badge stayed absolute inside hero_banner
  const hero = doc.root.children.find(c => c.id === 'hero');
  const badge = hero.children.find(c => c.id === 'badge_live');
  assert.equal(badge.layout.position, 'absolute');

  // Check heterogeneous gap preserved via margin.top on trigger_details
  const trig = doc.root.children.find(c => c.id === 'trigger_details');
  assert.ok(trig.layout.margin && trig.layout.margin.top > 10);

  const val = Validator.validateIR2(doc);
  assert.equal(val.valid, true);
  assert.equal(val.score, 100);
});

test('VlmBridge generic stress mutator and state diff', () => {
  const mockIr = {
    schemaVersion: '2.2.0',
    meta: { viewport: { width: 300, height: 200 } },
    assets: {},
    root: {
      id: 'root', type: 'Column', layout: { boundingBox: { x: 0, y: 0, width: 300, height: 200 } },
      meta: { renderMode: 'native' },
      children: [
        { id: 't1', type: 'Text', layout: { boundingBox: { x: 0, y: 0, width: 100, height: 20 } }, text: { content: '航速：12kn', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFF' } } } }, meta: { renderMode: 'native' } }
      ]
    }
  };
  const emptyDoc = VlmBridge.applyStressTestTexts(mockIr, 'empty');
  assert.equal(emptyDoc.root.children[0].text.content, '航速： --');

  const unbrokenDoc = VlmBridge.applyStressTestTexts(mockIr, 'unbroken');
  assert.match(unbrokenDoc.root.children[0].text.content, /LONG_TOKEN/);

  const altIr = Utils.deepClone(mockIr);
  altIr.root.children[0].text.content = '航速：24kn';
  const statePatch = VlmBridge.diffStatesFromIR(mockIr, altIr, 'fast_speed');
  assert.equal(statePatch.patches.length, 1);
  assert.equal(statePatch.patches[0].text.content, '航速：24kn');
});

test('L1Extractor parses compact outlined text <g> and pill <g> as Text instead of Vector', () => {
  const dText = 'M20 20 L22 20 L22 32 Z M26 20 Q30 20 30 26 Z M34 20 L38 20 L38 32 Z';
  const innerPath = makeMockEl('path', { d: dText, fill: '#FFFFFF' }, [], { left: 25, top: 18, width: 55, height: 14 });
  const textGroup = makeMockEl('g', {}, [innerPath], { left: 25, top: 18, width: 55, height: 14 });

  const pillRect = makeMockEl('rect', { x: 102, y: 18, width: 41, height: 24, rx: 12, fill: '#00B42A' }, [], { left: 102, top: 18, width: 41, height: 24 });
  const pillTextPath = makeMockEl('path', { d: dText, fill: '#FFFFFF' }, [], { left: 110, top: 25, width: 23, height: 11 });
  const pillTextGroup = makeMockEl('g', {}, [pillTextPath], { left: 110, top: 25, width: 23, height: 11 });
  const pillGroup = makeMockEl('g', {}, [pillRect, pillTextGroup], { left: 102, top: 18, width: 41, height: 24 });

  const rootSvg = {
    tagName: 'svg',
    children: [textGroup, pillGroup],
    ownerDocument: {
      defaultView: {
        getComputedStyle: (el) => {
          if (el === pillRect) return { display: 'block', visibility: 'visible', opacity: '1', fill: '#00B42A' };
          return { display: 'block', visibility: 'visible', opacity: '1', fill: '#FFFFFF' };
        },
        XMLSerializer: class { serializeToString() { return '<g/>'; } }
      }
    },
    getAttribute(k) { return k === 'width' ? '400' : k === 'height' ? '100' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 100 }; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };

  const scene = L1Extractor.extractL1Scene(rootSvg);
  const texts = scene.flatNodes.filter(n => n.type === 'Text');
  const boxes = scene.flatNodes.filter(n => n.type === 'Box');
  assert.equal(texts.length, 2);
  assert.equal(boxes.length, 1);
  assert.equal(scene.flatNodes.filter(n => n.type === 'Vector').length, 0);
});

test('LayoutInfer preserves heterogeneous Grid row gaps and indents metric value under label', () => {
  const mockL1 = {
    viewport: { x: 0, y: 0, width: 400, height: 260 },
    assets: { svg_a: { id: 'svg_a', kind: 'svg', content: '<svg/>', intrinsicSize: { width: 12, height: 14 } } },
    flatNodes: [
      { id: 'card', type: 'Box', boundingBox: { x: 0, y: 0, width: 400, height: 260 }, style: { fills: [{ type: 'solid', color: { value: '#111827' } }] } },
      // Row 1: Metric Icon + Label + Value indented under Label (x=47)
      { id: 'ic1', type: 'Vector', boundingBox: { x: 25, y: 88, width: 12, height: 14 }, media: { assetId: 'svg_a' } },
      { id: 'lbl1', type: 'Text', boundingBox: { x: 47, y: 88, width: 55, height: 13 }, text: { content: '会遇态势', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'ic2', type: 'Vector', boundingBox: { x: 226, y: 89, width: 10, height: 11 }, media: { assetId: 'svg_a' } },
      { id: 'lbl2', type: 'Text', boundingBox: { x: 247, y: 90, width: 33, height: 11 }, text: { content: 'MMSI', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'val1', type: 'Text', boundingBox: { x: 47, y: 109, width: 78, height: 19 }, text: { content: '交叉相遇', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'val2', type: 'Text', boundingBox: { x: 247, y: 111, width: 107, height: 15 }, text: { content: '412468180', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      // Row 2: 12px below Row 1 (y=140, since 109+19=128 -> gap=12)
      { id: 'ic3', type: 'Vector', boundingBox: { x: 26, y: 140, width: 11, height: 11 }, media: { assetId: 'svg_a' } },
      { id: 'lbl3', type: 'Text', boundingBox: { x: 46, y: 140, width: 55, height: 13 }, text: { content: '相对方位', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'ic4', type: 'Vector', boundingBox: { x: 226, y: 140, width: 10, height: 13 }, media: { assetId: 'svg_a' } },
      { id: 'lbl4', type: 'Text', boundingBox: { x: 246, y: 140, width: 27, height: 13 }, text: { content: '距离', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      // Row 3: 40px below Row 2 (y=193, since 140+13=153 -> gap=40)
      { id: 'ic5', type: 'Vector', boundingBox: { x: 26, y: 193, width: 10, height: 13 }, media: { assetId: 'svg_a' } },
      { id: 'lbl5', type: 'Text', boundingBox: { x: 47, y: 194, width: 25, height: 11 }, text: { content: 'CPA', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'ic6', type: 'Vector', boundingBox: { x: 225, y: 193, width: 12, height: 12 }, media: { assetId: 'svg_a' } },
      { id: 'lbl6', type: 'Text', boundingBox: { x: 246, y: 194, width: 33, height: 11 }, text: { content: 'TCPA', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } }
    ]
  };

  const doc = LayoutInfer.buildIR2Document(mockL1);
  const grid = doc.root.children.find(c => c.type === 'Grid');
  assert.ok(grid);
  assert.equal(grid.layout.rowGap, 12);
  // First two cells are metric_indented (Row(Vector, Column(Label, Value)))
  assert.equal(grid.children[0].type, 'Row');
  assert.equal(grid.children[0].children[0].id, 'ic1');
  assert.equal(grid.children[0].children[1].type, 'Column');
  assert.equal(grid.children[0].children[1].children[0].id, 'lbl1');
  assert.equal(grid.children[0].children[1].children[1].id, 'val1');
  // Row 3 cells (index 4 and 5) preserve extra 28px top margin (40 - 12 = 28)
  assert.equal(grid.children[4].layout.margin?.top, 28);
  assert.equal(grid.children[5].layout.margin?.top, 28);
});

test('LayoutInfer detects equal-slot Segmented Bar as 1fr Grid and Validator does not penalize lossless glyphs', () => {
  const mockL1 = {
    viewport: { x: 0, y: 0, width: 400, height: 120 },
    assets: { svg_g: { id: 'svg_g', kind: 'svg', content: '<svg overflow="visible"/>', intrinsicSize: { width: 56, height: 14 } } },
    flatNodes: [
      { id: 'card', type: 'Box', boundingBox: { x: 0, y: 0, width: 400, height: 120 }, style: { fills: [{ type: 'solid', color: { value: '#111827' } }] } },
      { id: 'seg_bar', type: 'Box', boundingBox: { x: 24, y: 20, width: 352, height: 38 }, style: { fills: [{ type: 'solid', color: { value: '#1F2937' } }], borderRadius: { topLeft: 19, topRight: 19, bottomRight: 19, bottomLeft: 19 } } },
      { id: 'tab_active', type: 'Box', boundingBox: { x: 26, y: 22, width: 174, height: 34 }, style: { fills: [{ type: 'solid', color: { value: '#374151' } }], borderRadius: { topLeft: 17, topRight: 17, bottomRight: 17, bottomLeft: 17 } } },
      { id: 't_tab1', type: 'Text', needsOcr: true, boundingBox: { x: 85, y: 32, width: 56, height: 14 }, text: { content: '[待回填文本 T1]', fallbackGlyphAssetId: 'svg_g', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 't_tab2', type: 'Text', needsOcr: true, boundingBox: { x: 256, y: 32, width: 64, height: 14 }, text: { content: '[待回填文本 T2]', fallbackGlyphAssetId: 'svg_g', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } }
    ]
  };

  const doc = LayoutInfer.buildIR2Document(mockL1);
  const seg = doc.root.children.find(c => c.id === 'seg_bar');
  assert.equal(seg.type, 'Grid');
  assert.equal(seg.layout.height.mode, 'fixed');
  assert.equal(seg.layout.height.value, 38);
  assert.equal(seg.children[0].layout.height.mode, 'fill');
  assert.equal(seg.children[0].layout.minHeight, undefined);
  assert.deepEqual(seg.layout.grid.templateColumns, ['1fr', '1fr']);
  assert.equal(seg.children[1].type, 'Row');
  assert.equal(seg.children[1].layout.justifyContent, 'center');

  const val = Validator.validateIR2(doc);
  assert.equal(val.valid, true);
  assert.equal(val.score, 100);
});

test('LayoutInfer preserves top-edge conservation on metric icons and avoids double right margin on padded rows', () => {
  const mockL1 = {
    viewport: { x: 0, y: 0, width: 400, height: 220 },
    assets: { svg_a: { id: 'svg_a', kind: 'svg', content: '<svg/>', intrinsicSize: { width: 14, height: 14 } } },
    flatNodes: [
      { id: 'card', type: 'Box', boundingBox: { x: 0, y: 0, width: 400, height: 220 }, style: { fills: [{ type: 'solid', color: { value: '#111827' } }] } },
      // Icon sits higher than short uppercase label (ib.y = 86 < lb.y = 89)
      { id: 'ic1', type: 'Vector', boundingBox: { x: 25, y: 86, width: 14, height: 14 }, media: { assetId: 'svg_a' } },
      { id: 'lbl1', type: 'Text', boundingBox: { x: 47, y: 89, width: 32, height: 10 }, text: { content: 'HDG', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'val1', type: 'Text', boundingBox: { x: 47, y: 108, width: 44, height: 16 }, text: { content: '36.7°', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'ic2', type: 'Vector', boundingBox: { x: 225, y: 86, width: 14, height: 14 }, media: { assetId: 'svg_a' } },
      { id: 'lbl2', type: 'Text', boundingBox: { x: 247, y: 89, width: 32, height: 10 }, text: { content: 'COG', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'val2', type: 'Text', boundingBox: { x: 247, y: 108, width: 44, height: 16 }, text: { content: '38.2°', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      // Second row to trigger 2-row Grid
      { id: 'ic3', type: 'Vector', boundingBox: { x: 25, y: 134, width: 14, height: 14 }, media: { assetId: 'svg_a' } },
      { id: 'lbl3', type: 'Text', boundingBox: { x: 47, y: 136, width: 32, height: 10 }, text: { content: 'SOG', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'ic4', type: 'Vector', boundingBox: { x: 225, y: 134, width: 14, height: 14 }, media: { assetId: 'svg_a' } },
      { id: 'lbl4', type: 'Text', boundingBox: { x: 247, y: 136, width: 32, height: 10 }, text: { content: 'SPD', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      // Padded footer box (x=16, w=368) with chevron at x=355..368 (padding.right = 16)
      { id: 'footer_bar', type: 'Box', boundingBox: { x: 16, y: 168, width: 368, height: 36 }, style: { fills: [{ type: 'solid', color: { value: '#1F2937' } }] } },
      { id: 'footer_lbl', type: 'Text', boundingBox: { x: 32, y: 178, width: 34, height: 16 }, text: { content: '详情', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'footer_chev', type: 'Vector', boundingBox: { x: 355, y: 182, width: 13, height: 8 }, media: { assetId: 'svg_a' } }
    ]
  };

  const doc = LayoutInfer.buildIR2Document(mockL1);
  const grid = doc.root.children.find(c => c.type === 'Grid');
  assert.ok(grid);
  const firstCell = grid.children[0];
  assert.equal(firstCell.children[0].layout.margin, undefined);
  assert.equal(firstCell.children[1].layout.margin?.top, 3);

  const footer = doc.root.children.find(c => c.id === 'footer_bar');
  assert.equal(footer.type, 'Row');
  assert.equal(footer.layout.padding.right, 16);
  assert.equal(footer.children[1].layout.margin, undefined);
});

test('StyleParser preserves zero stop-opacity and bakes opacity for Box without leaking to children', () => {
  const stops = [
    makeMockEl('stop', { offset: '0%', 'stop-color': '#38BDF8', 'stop-opacity': '0.8' }),
    makeMockEl('stop', { offset: '100%', 'stop-color': '#38BDF8', 'stop-opacity': '0' })
  ];
  const gradEl = makeMockEl('linearGradient', { x1: '0', y1: '0', x2: '1', y2: '0' }, stops);
  const paint = StyleParser.parseLinearGradient(gradEl, 1, { x: 0, y: 0, width: 100, height: 20 });
  assert.equal(paint.stops[1].color.value, 'rgba(56, 189, 248, 0)');

  const rectEl = makeMockEl('rect', { x: 0, y: 0, width: 120, height: 40, fill: '#202536', stroke: '#FFFFFF' });
  const csRect = { fill: '#202536', fillOpacity: '1', stroke: '#FFFFFF', strokeWidth: '1', strokeOpacity: '1', opacity: '0.8' };
  const boxRes = StyleParser.extractFullStyle(rectEl, csRect, null, {}, { opacity: 0.5, targetBox: { x: 0, y: 0, width: 120, height: 40 } });
  assert.equal(boxRes.style.opacity, undefined);
  assert.equal(boxRes.style.fills[0].color.value, 'rgba(32, 37, 54, 0.4)');
  assert.equal(boxRes.style.border.all.paint.color.value, 'rgba(255, 255, 255, 0.4)');

  const imgEl = makeMockEl('image', { x: 0, y: 0, width: 40, height: 40 });
  const imgRes = StyleParser.extractFullStyle(imgEl, { opacity: '0.7' }, null, {}, { opacity: 0.5, bakeOpacity: false });
  assert.equal(imgRes.style.opacity, 0.35);
});

test('L1Extractor detects evenodd hollow border ring, filter-immune bbox, and bakes <g opacity> into text', () => {
  const outerD = 'M14 0H806L820 14V60L806 74H14L0 60V14Z';
  const innerD = 'M14 1.5H806L818.5 14V60L806 72.5H14L1.5 60V14Z';
  const ringPath = makeMockEl('path', { id: 'ring', 'fill-rule': 'evenodd', d: outerD + innerD, fill: '#94A3B8' }, [], { left: 0, top: 0, width: 820, height: 74 });
  const bgPath = makeMockEl('path', { id: 'bg', d: outerD, fill: '#1E2538' }, [], { left: 0, top: 0, width: 820, height: 74 });
  bgPath.getBBox = () => ({ x: 0, y: 0, width: 820, height: 74 });
  bgPath.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  // Simulate inflated shadow getBoundingClientRect() vs exact getBBox()
  bgPath.getBoundingClientRect = () => ({ left: -12, top: -8, width: 844, height: 98 });

  const txtEl = makeMockEl('text', { x: 24, y: 28, fill: '#FFFFFF', 'font-size': '14' }, [], { left: 24, top: 16, width: 60, height: 18 }, '状态');
  const opGroup = makeMockEl('g', { opacity: '0.8' }, [txtEl], { left: 24, top: 16, width: 60, height: 18 });
  const filterGroup = makeMockEl('g', { filter: 'url(#shadow)' }, [bgPath, ringPath, opGroup], { left: -12, top: -8, width: 844, height: 98 });
  bgPath.parentNode = filterGroup;

  const rootSvg = {
    tagName: 'svg',
    children: [filterGroup],
    ownerDocument: {
      defaultView: {
        getComputedStyle: (el) => ({
          display: 'block',
          visibility: 'visible',
          opacity: el === opGroup ? '0.8' : '1',
          fill: el.getAttribute('fill') || 'none',
          fillRule: el.getAttribute('fill-rule') || 'nonzero'
        }),
        XMLSerializer: class { serializeToString() { return '<path/>'; } }
      }
    },
    getAttribute(k) { return k === 'width' ? '820' : k === 'height' ? '74' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 820, height: 74 }; },
    getScreenCTM() { return { inverse: () => ({ multiply: (m) => m }) }; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };

  const scene = L1Extractor.extractL1Scene(rootSvg);
  const card = scene.flatNodes.find(n => n.type === 'Box');
  assert.ok(card);
  assert.deepEqual(card.boundingBox, { x: 0, y: 0, width: 820, height: 74 });
  assert.ok(card.style.border?.all);
  assert.equal(card.style.border.all.width, 1.5);
  assert.equal(card.style.border.all.paint.color.value, '#94A3B8');

  const textNode = scene.flatNodes.find(n => n.type === 'Text');
  assert.equal(textNode.style, undefined);
  assert.equal(textNode.text.style.fill.color.value, 'rgba(255, 255, 255, 0.8)');
});

test('LayoutInfer preserves horizontal multi-section bar as flat Row and simulator prevents drifting space-between', () => {
  const mockL1 = {
    viewport: { x: 0, y: 0, width: 820, height: 74 },
    assets: {
      ic_s: { id: 'ic_s', kind: 'svg', content: '<svg/>', intrinsicSize: { width: 20, height: 26 } },
      ic_a: { id: 'ic_a', kind: 'svg', content: '<svg/>', intrinsicSize: { width: 12, height: 32 } }
    },
    flatNodes: [
      { id: 'bar', type: 'Box', boundingBox: { x: 0, y: 0, width: 820, height: 74 }, style: { fills: [{ type: 'solid', color: { value: '#1E2538' } }], border: { align: 'inside', all: { width: 1.5, style: 'solid', paint: { type: 'solid', color: { value: '#64748B' } } } } } },
      { id: 'shield_box', type: 'Box', boundingBox: { x: 16, y: 15, width: 44, height: 44 }, style: { fills: [{ type: 'solid', color: { value: '#172033' } }] } },
      { id: 'shield_ic', type: 'Vector', boundingBox: { x: 28, y: 24, width: 20, height: 26 }, media: { assetId: 'ic_s' } },
      { id: 'mode_lbl', type: 'Text', boundingBox: { x: 78, y: 18, width: 72, height: 14 }, text: { content: '当前行驶模式', style: { fontSize: 12, fill: { type: 'solid', color: { value: '#94A3B8' } } } } },
      { id: 'mode_val', type: 'Text', boundingBox: { x: 78, y: 39, width: 96, height: 18 }, text: { content: '本地自主航行', style: { fontSize: 16, fill: { type: 'solid', color: { value: '#F8FAFC' } } } } },
      { id: 'div1', type: 'Divider', boundingBox: { x: 210, y: 15, width: 1, height: 44 }, style: { fills: [{ type: 'solid', color: { value: '#334155' } }] } },
      { id: 'arr_l', type: 'Vector', boundingBox: { x: 236, y: 22, width: 12, height: 32 }, media: { assetId: 'ic_a' } },
      { id: 'arr_r', type: 'Vector', boundingBox: { x: 270, y: 22, width: 12, height: 32 }, media: { assetId: 'ic_a' } },
      { id: 'rudder', type: 'Text', boundingBox: { x: 322, y: 29, width: 52, height: 18 }, text: { content: '左舵 2°', style: { fontSize: 15, fill: { type: 'solid', color: { value: '#E2E8F0' } } } } },
      { id: 'prop_lbl', type: 'Text', boundingBox: { x: 415, y: 19, width: 98, height: 16 }, text: { content: '左螺旋桨转速：', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#E2E8F0' } } } } },
      { id: 'prop_val', type: 'Text', boundingBox: { x: 415, y: 40, width: 64, height: 18 }, text: { content: '1000rpm', style: { fontSize: 15, fill: { type: 'solid', color: { value: '#F8FAFC' } } } } },
      { id: 'div2', type: 'Divider', boundingBox: { x: 564, y: 15, width: 1, height: 44 }, style: { fills: [{ type: 'solid', color: { value: '#334155' } }] } },
      { id: 'st_lbl', type: 'Text', boundingBox: { x: 586, y: 19, width: 52, height: 16 }, text: { content: '就绪状态', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#94A3B8' } } } } },
      { id: 'dot_g', type: 'Box', boundingBox: { x: 691, y: 20, width: 9, height: 9 }, style: { fills: [{ type: 'solid', color: { value: '#22C55E' } }] } },
      { id: 'txt_g', type: 'Text', boundingBox: { x: 708, y: 18, width: 52, height: 16 }, text: { content: '自主航行', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#E2E8F0' } } } } },
      { id: 'dot_r', type: 'Box', boundingBox: { x: 691, y: 45, width: 9, height: 9 }, style: { fills: [{ type: 'solid', color: { value: '#EF4444' } }] } },
      { id: 'txt_r', type: 'Text', boundingBox: { x: 708, y: 43, width: 52, height: 16 }, text: { content: '远程驾控', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#E2E8F0' } } } } }
    ]
  };

  const doc = LayoutInfer.buildIR2Document(mockL1);
  assert.equal(doc.root.type, 'Row');
  assert.equal(doc.root.layout.maxWidth, undefined);
  assert.ok(doc.root.style?.border?.all);
  assert.ok(doc.root.children.length >= 7);
  // Check coordinate conservation: no section drifted due to space-between even distribution
  for (let i = 1; i < doc.root.children.length; i++) {
    const prev = doc.root.children[i - 1];
    const curr = doc.root.children[i];
    assert.ok(curr.layout.boundingBox.x >= prev.layout.boundingBox.x + prev.layout.boundingBox.width - 2);
  }
});

test('L1Extractor.getBBoxTransformed converts viewBox user units into CSS pixels relative to rootRect', () => {
  const pathEl = makeMockEl('path', { id: 'scaled_card', d: 'M0 0 H800 V100 H0 Z', fill: '#1E2538' }, [], { left: -10, top: 0, width: 440, height: 90 });
  pathEl.getBBox = () => ({ x: 0, y: 0, width: 800, height: 100 });
  pathEl.getScreenCTM = () => ({ a: 0.5, b: 0, c: 0, d: 0.5, e: 10, f: 20 });
  const filterGroup = makeMockEl('g', { filter: 'url(#shadow)' }, [pathEl], { left: -10, top: 0, width: 440, height: 90 });
  pathEl.parentNode = filterGroup;

  const rootSvg = {
    tagName: 'svg',
    children: [filterGroup],
    ownerDocument: {
      defaultView: {
        getComputedStyle: (el) => ({ display: 'block', visibility: 'visible', opacity: '1', fill: el.getAttribute('fill') || 'none' }),
        XMLSerializer: class { serializeToString() { return '<path/>'; } }
      }
    },
    getAttribute(k) { return k === 'width' ? '400' : k === 'height' ? '50' : k === 'viewBox' ? '0 0 800 100' : null; },
    getBoundingClientRect() { return { left: 10, top: 20, width: 400, height: 50 }; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };

  const scene = L1Extractor.extractL1Scene(rootSvg);
  const card = scene.flatNodes.find(n => n.type === 'Box');
  assert.ok(card);
  assert.deepEqual(card.boundingBox, { x: 0, y: 0, width: 400, height: 50 });
});

test('L1Extractor.isRectLikePath classifies solid chamfered frames vs multi-subpath brackets and hollow U-shapes', () => {
  const chamferedSolid = 'M355.8 189 L361.5 196.6 L361.5 285.3 L355.8 294 L119.2 294 L113.5 286.3 L113.5 196 L119.2 189 Z';
  assert.equal(L1Extractor.isRectLikePath(chamferedSolid, { x: 113.5, y: 189, width: 248, height: 105 }), true);

  const bracketOutline = 'M113.5 222.4 L113.5 196.7 L119.4 189 L355.6 189 L361.5 196.7 L361.5 222.4 L360.6 222.4 L360.6 196.9 L355.1 190 L119.6 190 L114.3 196.9 L114.3 222.4 Z M361.5 260.6 L361.5 286.3 L355.6 294 L119.4 294 L113.5 286.3 L113.5 260.6 L114.3 260.6 L114.3 286.1 L119.9 293 L355.1 293 L360.6 286.1 L360.6 260.6 Z';
  assert.equal(L1Extractor.isRectLikePath(bracketOutline, { x: 113.5, y: 189, width: 248, height: 105 }), false);

  const hollowU = 'M364.5 263 L364.5 293 L358.5 302 L119.5 302 L113.5 293 L113.5 263 L114.4 263 L114.4 292.8 L119.7 300.8 L358.3 300.8 L363.6 292.8 L363.6 263 Z';
  assert.equal(L1Extractor.isRectLikePath(hollowU, { x: 113.5, y: 263, width: 251, height: 39 }), false);
});

test('L1Extractor preserves <g style="opacity:0.7"> on single-outlined-text groups', () => {
  const dText = 'M114 324 L120 324 L120 334 Z M133 324 Q138 324 138 330 Z M150 324 L156 324 L156 334 Z';
  const innerPath = makeMockEl('path', { d: dText, fill: '#FFFFFF' }, [], { left: 114, top: 322, width: 80, height: 18 });
  const opGroup = makeMockEl('g', { style: 'opacity:0.7;' }, [innerPath], { left: 114, top: 322, width: 80, height: 18 });

  const rootSvg = {
    tagName: 'svg',
    children: [opGroup],
    ownerDocument: {
      defaultView: {
        getComputedStyle: (el) => ({
          display: 'block',
          visibility: 'visible',
          opacity: el === opGroup ? '0.7' : '1',
          fill: el.getAttribute('fill') || 'none'
        }),
        XMLSerializer: class {
          serializeToString(node) {
            const op = node.getAttribute('opacity');
            return op ? `<path opacity="${op}"/>` : '<path/>';
          }
        }
      }
    },
    getAttribute(k) { return k === 'width' ? '400' : k === 'height' ? '400' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 400 }; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };

  const scene = L1Extractor.extractL1Scene(rootSvg);
  const txt = scene.flatNodes.find(n => n.type === 'Text');
  assert.ok(txt);
  assert.equal(txt.text.style.fill.color.value, 'rgba(255, 255, 255, 0.7)');
  assert.match(scene.assets[txt.text.fallbackGlyphAssetId].content, /opacity="0\.7"/);
});

test('L1Extractor & LayoutInfer attach clipped overflowing ambient glow to host container with clipsContent and signed inset', () => {
  const clipRect = makeMockEl('rect', { x: '50', y: '50', width: '400', height: '200', rx: '10' });
  const clipPath = makeMockEl('clipPath', { id: 'card_clip' }, [clipRect]);
  const blurNode = makeMockEl('feGaussianBlur', { stdDeviation: '50' });
  const blurFilter = makeMockEl('filter', { id: 'glow_blur' }, [blurNode]);

  const cardRect = makeMockEl('rect', { id: 'host_card', x: '50', y: '50', width: '400', height: '200', rx: '10', fill: '#202536' }, [], { left: 50, top: 50, width: 400, height: 200 });
  const glowEllipse = makeMockEl('ellipse', { id: 'corner_glow', cx: '50', cy: '50', rx: '75', ry: '75', fill: '#263FEC', filter: 'url(#glow_blur)' }, [], { left: -90, top: -90, width: 280, height: 280 });
  glowEllipse.getBBox = () => ({ x: -25, y: -25, width: 150, height: 150 });
  glowEllipse.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  const titleTxt = makeMockEl('text', { x: '70', y: '80', fill: '#FFFFFF', 'font-size': '16' }, [], { left: 70, top: 64, width: 100, height: 20 }, '电量详情');
  const subTxt = makeMockEl('text', { x: '70', y: '140', fill: '#FFFFFF', 'font-size': '14' }, [], { left: 70, top: 124, width: 100, height: 18 }, 'SOC 84%');

  const clippedGroup = makeMockEl('g', { 'clip-path': 'url(#card_clip)' }, [cardRect, glowEllipse, titleTxt, subTxt], { left: -90, top: -90, width: 540, height: 340 });
  glowEllipse.parentNode = clippedGroup;

  const rootSvg = {
    tagName: 'svg',
    children: [clippedGroup],
    ownerDocument: {
      defaultView: {
        getComputedStyle: (el) => ({
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          fill: el.getAttribute('fill') || 'none'
        }),
        XMLSerializer: class { serializeToString() { return '<path/>'; } }
      }
    },
    getAttribute(k) { return k === 'width' ? '500' : k === 'height' ? '300' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 500, height: 300 }; },
    querySelectorAll() { return []; },
    querySelector(sel) {
      if (sel.includes('card_clip')) return clipPath;
      if (sel.includes('glow_blur')) return blurFilter;
      return null;
    }
  };

  const scene = L1Extractor.extractL1Scene(rootSvg);
  const host = scene.flatNodes.find(n => n.id.startsWith('box_'));
  const glow = scene.flatNodes.find(n => n.id.startsWith('circle_'));
  assert.equal(host.clipsContent, true);
  assert.equal(glow.isDecoration, true);
  assert.deepEqual(glow.boundingBox, { x: -25, y: -25, width: 150, height: 150 });

  const ir = LayoutInfer.buildIR2Document(scene);
  const hostIr = ir.root.children.find(c => c.id === host.id);
  assert.ok(hostIr);
  assert.equal(hostIr.layout.clipsContent, true);
  const glowIr = hostIr.children.find(c => c.id === glow.id);
  assert.ok(glowIr);
  assert.equal(glowIr.layout.position, 'absolute');
  assert.deepEqual(glowIr.layout.inset, { top: -75, left: -75 });
  assert.equal(glowIr.layout.zIndex, 0);
  const titleIr = hostIr.children.find(c => c.type === 'Text');
  assert.equal(titleIr.layout.zIndex, 1);
  assert.ok(hostIr.children.indexOf(glowIr) < hostIr.children.indexOf(titleIr));
});

test('StyleParser resolves <linearGradient href="#base"> stop inheritance and currentColor', () => {
  const stop1 = makeMockEl('stop', { offset: '0%', 'stop-color': '#38BDF8', 'stop-opacity': '1' });
  const stop2 = makeMockEl('stop', { offset: '100%', 'stop-color': '#0284C7', 'stop-opacity': '0.8' });
  const baseGrad = makeMockEl('linearGradient', { id: 'grad_base' }, [stop1, stop2]);
  baseGrad.querySelectorAll = (sel) => (sel === 'stop' ? [stop1, stop2] : []);
  const childGrad = makeMockEl('linearGradient', { id: 'grad_child', x1: '0', y1: '0', x2: '1', y2: '1', href: '#grad_base' });
  childGrad.querySelectorAll = () => [];
  const fakeRoot = {
    querySelector(sel) {
      if (sel.includes('grad_base')) return baseGrad;
      if (sel.includes('grad_child')) return childGrad;
      return null;
    }
  };
  const rectEl = makeMockEl('rect', { fill: 'url(#grad_child)', stroke: 'currentColor', 'stroke-width': '2' });
  const paint = StyleParser.resolveFillPaint(rectEl, { fill: 'url(#grad_child)', fillOpacity: '1' }, fakeRoot, {}, { x: 0, y: 0, width: 100, height: 40 });
  assert.equal(paint.type, 'linearGradient');
  assert.equal(paint.stops.length, 2);
  assert.equal(paint.stops[0].color.value, '#38BDF8');

  const border = StyleParser.resolveBorder(rectEl, { stroke: 'currentColor', strokeWidth: '2', color: '#F59E0B' }, fakeRoot, {});
  assert.equal(border.all.paint.color.value, '#F59E0B');
});

test('LayoutInfer recognizes vertical Scroll container and preserves left-aligned single-child container', () => {
  const scrollScene = {
    viewport: { x: 0, y: 0, width: 320, height: 220 },
    assets: {},
    flatNodes: [
      {
        id: 'list_vp',
        name: 'scroll_list',
        type: 'Box',
        clipsContent: true,
        boundingBox: { x: 0, y: 0, width: 320, height: 220 },
        style: { fills: [{ type: 'solid', color: { value: '#111827' } }] },
        _paintOrder: 1
      },
      {
        id: 'item_1',
        type: 'Box',
        boundingBox: { x: 16, y: 16, width: 288, height: 90 },
        style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] },
        _clipBox: { x: 0, y: 0, width: 320, height: 220 },
        _paintOrder: 2
      },
      {
        id: 'item_2',
        type: 'Box',
        boundingBox: { x: 16, y: 118, width: 288, height: 90 },
        style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] },
        _clipBox: { x: 0, y: 0, width: 320, height: 220 },
        _paintOrder: 3
      },
      {
        id: 'item_3',
        type: 'Box',
        boundingBox: { x: 16, y: 220, width: 288, height: 90 },
        style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] },
        _clipBox: { x: 0, y: 0, width: 320, height: 220 },
        _paintOrder: 4
      }
    ]
  };
  const doc = LayoutInfer.buildIR2Document(scrollScene);
  assert.equal(doc.root.type, 'Scroll');
  assert.equal(doc.root.layout.scrollDirection, 'vertical');
  assert.equal(doc.root.layout.height.value, 220);
  assert.equal(doc.root.children.length, 3);

  const leftTitleScene = {
    viewport: { x: 0, y: 0, width: 360, height: 50 },
    assets: {},
    flatNodes: [
      {
        id: 'hdr_box',
        type: 'Box',
        boundingBox: { x: 0, y: 0, width: 360, height: 50 },
        style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] },
        _paintOrder: 1
      },
      {
        id: 'T1',
        type: 'Text',
        boundingBox: { x: 4, y: 14, width: 80, height: 22 },
        text: { content: '左对齐标题', style: { fontSize: 16, fill: { type: 'solid', color: { value: '#FFF' } } } },
        _paintOrder: 2
      }
    ]
  };
  const titleDoc = LayoutInfer.buildIR2Document(leftTitleScene);
  assert.equal(titleDoc.root.type, 'Row');
  assert.equal(titleDoc.root.layout.justifyContent, 'start');
});

test('LocalOcr normalizes Windows CJK spacing, decimal middle dots, and sibling sequence context', () => {
  const LocalOcr = require('../packages/ir2-core/local-ocr');
  assert.equal(LocalOcr.cleanRecognizedText([{ words: [{ text: '剩', x: 150, w: 20 }, { text: '余', x: 175, w: 20 }, { text: '里', x: 200, w: 20 }, { text: '程', x: 225, w: 20 }] }], 120), '剩余里程');
  assert.equal(LocalOcr.cleanRecognizedText([{ words: [{ text: '内容', x: 16, w: 60 }, { text: '84', x: 144, w: 30 }, { text: '·', x: 176, w: 6 }, { text: '5', x: 185, w: 14 }, { text: '％', x: 202, w: 20 }] }], 128), '84.5 %');
  const ctx = LocalOcr.reconcileContextualTokens({ T1: 'PI', T2: 'P2', T3: '84.5 %', T4: '81 3 %' });
  assert.deepEqual(ctx, { T1: 'P1', T2: 'P2', T3: '84.5 %', T4: '81.3 %' });
});

test('VlmBridge.fitTextMetricsSync fits exact fontSize/fontWeight via TextMetrics + ink density and L1Extractor scales native <text> by CTM', () => {
  // Lowercase x-height text "ac" rendered at 20px has ink height 10.4px (naive estimation gives 14px!)
  const fit = VlmBridge.fitTextMetricsSync(
    (fs) => ({ actualBoundingBoxAscent: fs * 0.52, actualBoundingBoxDescent: 0, width: fs * 1.1 }),
    'ac',
    { width: 22, height: 10.4 },
    (fs, fw) => ({
      mh: fs * 0.52,
      mw: fs * 1.1,
      density: fw >= 600 ? 0.44 : 0.29
    }),
    0.435
  );
  assert.equal(fit.fontSize, 20);
  assert.equal(fit.fontWeight, 600);

  // Scaled native <text font-size="14"> inside 2x viewBox/CTM should scale to 28px CSS px
  const textEl = makeMockEl('text', { x: '10', y: '24', fill: '#FFFFFF', 'font-size': '14' }, [], { left: 20, top: 20, width: 80, height: 32 }, 'Scaled');
  textEl.getScreenCTM = () => ({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
  const rootSvg = {
    tagName: 'svg',
    children: [textEl],
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', fill: '#FFFFFF', fontSize: '14px' }),
        XMLSerializer: class { serializeToString() { return ''; } }
      }
    },
    getAttribute(k) { return k === 'width' ? '400' : k === 'height' ? '200' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 200 }; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };
  const scene = L1Extractor.extractL1Scene(rootSvg);
  const tNode = scene.flatNodes.find(n => n.type === 'Text');
  assert.equal(tNode.text.style.fontSize, 28);
});

test('L1Extractor preserves small 11x31 evenodd terminal pills as Vector and LayoutInfer anchors edge-protruding overlays with macro-gutter Grid', () => {
  // 1) Small 11x31 evenodd hollow pill must remain lossless Vector (not unrounded Box)
  const pillOuter = 'M2 0H9L11 2V29L9 31H2L0 29V2Z';
  const pillInner = 'M2 1.5H9L9.5 2V29L9 29.5H2L1.5 29V2Z';
  const smallPillEl = makeMockEl('path', { id: 'small_pill', 'fill-rule': 'evenodd', d: pillOuter + pillInner, fill: '#FFFFFF' }, [], { left: 10, top: 10, width: 11, height: 31 });
  smallPillEl.getBBox = () => ({ x: 10, y: 10, width: 11, height: 31 });
  smallPillEl.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  const tinySvg = {
    tagName: 'svg',
    children: [smallPillEl],
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', fill: '#FFFFFF' }),
        XMLSerializer: class { serializeToString() { return '<path d="M0 0"/>'; } }
      }
    },
    getAttribute(k) { return k === 'width' ? '100' : k === 'height' ? '60' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 60 }; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };
  const pillScene = L1Extractor.extractL1Scene(tinySvg);
  const pillNode = pillScene.flatNodes.find(n => n.type !== 'Box' || n.id !== 'root_0');
  assert.ok(pillNode);
  assert.equal(pillNode.type, 'Vector');

  // 2) Macro-gutter 2-column battery dashboard + edge-protruding terminal overlays (-3px)
  const dashScene = {
    viewport: { x: 0, y: 0, width: 866, height: 368 },
    assets: {
      cap: { id: 'cap', kind: 'svg', content: '<svg/>', intrinsicSize: { width: 11, height: 31 } }
    },
    flatNodes: [
      { id: 'panel', type: 'Box', boundingBox: { x: 0, y: 0, width: 866, height: 368 }, style: { fills: [{ type: 'solid', color: { value: '#151926' } }] } },
      { id: 'hdr', type: 'Text', boundingBox: { x: 24, y: 20, width: 140, height: 24 }, text: { content: '剩余里程与电量', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'hdiv', type: 'Divider', boundingBox: { x: 0, y: 68, width: 866, height: 1 }, style: { fills: [{ type: 'solid', color: { value: 'rgba(255,255,255,0.08)' } }] } },
      { id: 'p1_lbl', type: 'Text', boundingBox: { x: 64, y: 92, width: 22, height: 20 }, text: { content: 'P1', style: { fontSize: 16, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } },
      { id: 'p2_lbl', type: 'Text', boundingBox: { x: 425, y: 92, width: 22, height: 20 }, text: { content: 'P2', style: { fontSize: 16, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } },
      { id: 'bat1', type: 'Box', boundingBox: { x: 64, y: 128, width: 213, height: 76 }, style: { fills: [{ type: 'solid', color: { value: '#1E2538' } }] } },
      { id: 'cap1_l', type: 'Vector', boundingBox: { x: 61, y: 150, width: 11, height: 31 }, media: { assetId: 'cap' } },
      { id: 'cell1', type: 'Box', boundingBox: { x: 80, y: 136, width: 42, height: 60 }, style: { fills: [{ type: 'solid', color: { value: '#16A34A' } }] } },
      { id: 'cap1_r', type: 'Vector', boundingBox: { x: 270, y: 150, width: 11, height: 31 }, media: { assetId: 'cap' } },
      { id: 'bat2', type: 'Box', boundingBox: { x: 425, y: 128, width: 213, height: 76 }, style: { fills: [{ type: 'solid', color: { value: '#1E2538' } }] } },
      { id: 'cap2_l', type: 'Vector', boundingBox: { x: 422, y: 150, width: 11, height: 31 }, media: { assetId: 'cap' } },
      { id: 'cell2', type: 'Box', boundingBox: { x: 441, y: 136, width: 42, height: 60 }, style: { fills: [{ type: 'solid', color: { value: '#16A34A' } }] } },
      { id: 'cap2_r', type: 'Vector', boundingBox: { x: 631, y: 150, width: 11, height: 31 }, media: { assetId: 'cap' } },
      // Sub-blocks inside each column separated by 140px+ macro gutter but containing dividers + values
      { id: 'k1', type: 'Text', boundingBox: { x: 64, y: 226, width: 74, height: 18 }, text: { content: '电池SOC剩余', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } },
      { id: 'v1', type: 'Text', boundingBox: { x: 64, y: 256, width: 62, height: 22 }, text: { content: '84.5 %', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'd1', type: 'Divider', boundingBox: { x: 173, y: 228, width: 1, height: 50 }, style: { fills: [{ type: 'solid', color: { value: 'rgba(255,255,255,0.12)' } }] } },
      { id: 'k2', type: 'Text', boundingBox: { x: 188, y: 226, width: 56, height: 18 }, text: { content: '剩余里程', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } },
      { id: 'v2', type: 'Text', boundingBox: { x: 188, y: 256, width: 91, height: 22 }, text: { content: '54.08 km', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'k3', type: 'Text', boundingBox: { x: 425, y: 226, width: 74, height: 18 }, text: { content: '电池SOC剩余', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } },
      { id: 'v3', type: 'Text', boundingBox: { x: 425, y: 256, width: 62, height: 22 }, text: { content: '81.3 %', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'd2', type: 'Divider', boundingBox: { x: 534, y: 228, width: 1, height: 50 }, style: { fills: [{ type: 'solid', color: { value: 'rgba(255,255,255,0.12)' } }] } },
      { id: 'k4', type: 'Text', boundingBox: { x: 549, y: 226, width: 56, height: 18 }, text: { content: '剩余里程', style: { fontSize: 13, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } },
      { id: 'v4', type: 'Text', boundingBox: { x: 549, y: 256, width: 91, height: 22 }, text: { content: '52.03 km', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#FFF' } } } } }
    ]
  };
  const dashDoc = LayoutInfer.buildIR2Document(dashScene);
  const grid = dashDoc.root.children.find(c => c.type === 'Grid');
  assert.ok(grid, 'Macro-gutter 2-column dashboard must infer Grid instead of coupled Rows');
  assert.equal(grid.layout.grid.templateColumns.length, 2);

  const findById = (n, id) => n.id === id ? n : (n.children || []).map(c => findById(c, id)).find(Boolean);
  const cap1L = findById(dashDoc.root, 'cap1_l');
  const cap1R = findById(dashDoc.root, 'cap1_r');
  assert.equal(cap1L.layout.position, 'absolute');
  assert.equal(cap1L.layout.inset.left, -3);
  assert.equal(cap1R.layout.position, 'absolute');
  assert.equal(cap1R.layout.inset.right, -4);
});

test('applyVlmPatch prevents single-line OCR text wrapping, preserves regular fontWeight, and root overflow becomes fixed Scroll', () => {
  const VlmBridge = require('../packages/ir2-core/vlm-bridge');
  const HtmlEmitter = require('../packages/emitters/html-emitter');
  const doc0 = LayoutInfer.buildIR2Document({
    viewport: { x: 0, y: 0, width: 380, height: 140 },
    assets: {
      g1: { id: 'g1', kind: 'svg', content: '<svg/>', intrinsicSize: { width: 96, height: 18 } },
      g2: { id: 'g2', kind: 'svg', content: '<svg/>', intrinsicSize: { width: 32, height: 18 } }
    },
    flatNodes: [
      { id: 'card', type: 'Box', boundingBox: { x: 0, y: 0, width: 380, height: 140 }, style: { fills: [{ type: 'solid', color: { value: '#151926' } }] } },
      { id: 'lbl', type: 'Text', needsOcr: true, boundingBox: { x: 20, y: 20, width: 96, height: 18 }, text: { content: '[T1]', fallbackGlyphAssetId: 'g1', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'pill', type: 'Box', boundingBox: { x: 160, y: 16, width: 196, height: 26 }, style: { fills: [{ type: 'solid', color: { value: '#262B3D' } }] } },
      { id: 'val', type: 'Text', needsOcr: true, boundingBox: { x: 172, y: 20, width: 26, height: 18 }, text: { content: '[T2]', fallbackGlyphAssetId: 'g2', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFF' } } } } },
      { id: 'unit', type: 'Text', needsOcr: true, boundingBox: { x: 312, y: 20, width: 32, height: 18 }, text: { content: '[T3]', fallbackGlyphAssetId: 'g2', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#9CA3AF' } } } } },
      // Item clipped below SVG viewport height=140
      { id: 'clipped_row', type: 'Text', boundingBox: { x: 20, y: 152, width: 60, height: 18 }, text: { content: '急停', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFF' } } } } }
    ]
  });

  assert.equal(doc0.root.type, 'Scroll');
  assert.equal(doc0.root.layout.height.mode, 'fixed');
  assert.equal(doc0.root.layout.height.value, 140);

  const { doc } = VlmBridge.applyVlmPatch(doc0, {
    lbl: '预控电流(Arms)',
    val: '400',
    unit: 'Arms'
  });
  const htmlFlow = HtmlEmitter.emitHtmlDocument(doc);
  const htmlAbs = HtmlEmitter.emitHtmlDocument(doc, { absoluteMode: true });
  assert.match(htmlFlow, /height:140px/);
  assert.match(htmlFlow, /overflow-y:auto/);
  assert.match(htmlFlow, /white-space:nowrap[^>]*>400</);
  assert.match(htmlFlow, /white-space:nowrap[^>]*>Arms</);
  assert.match(htmlAbs, /white-space:nowrap[^>]*>预控电流\(Arms\)</);

  // Regular 400 text should stay 400 even when bold width is slightly closer
  const regFit = VlmBridge.fitTextMetricsSync(
    (fs) => ({ actualBoundingBoxAscent: fs * 0.85, actualBoundingBoxDescent: fs * 0.15, width: fs * 4 }),
    '400',
    { width: 57, height: 14 },
    (fs, fw) => ({
      mh: fs,
      mw: fw >= 600 ? fs * 4.08 : fs * 4.0,
      density: fw >= 600 ? 0.38 : 0.23
    }),
    0.225
  );
  assert.equal(regFit.fontWeight, 400);
});

test('HtmlEmitter strips baked translate transform, Stack keeps fixed bounds, and Row Text uses valid nowrap without ellipsis', () => {
  const Validator = require('../packages/ir2-core/validator');
  const HtmlEmitter = require('../packages/emitters/html-emitter');
  const scene = {
    viewport: { x: 0, y: 0, width: 400, height: 120 },
    assets: {},
    flatNodes: [
      { id: 'card', type: 'Box', boundingBox: { x: 0, y: 0, width: 400, height: 120 }, style: { fills: [{ type: 'solid', color: { value: '#FFFFFF' } }] } },
      // Translated Row in SVG (boundingBox already at y=64, transform should not double-translate in CSS)
      {
        id: 'sub_bar',
        type: 'Box',
        boundingBox: { x: 0, y: 64, width: 400, height: 40 },
        style: { fills: [{ type: 'solid', color: { value: '#F8FAFC' } }], transform: { translate: { x: 5, y: 64 } } }
      },
      { id: 't_nav', type: 'Text', boundingBox: { x: 16, y: 74, width: 63, height: 20 }, text: { content: '管理员', style: { fontSize: 20, fill: { type: 'solid', color: { value: '#111827' } } } } },
      // Layered overlapping pair -> Stack must retain fixed 30x15 instead of hug 0x0
      { id: 'st_a', type: 'Text', boundingBox: { x: 120, y: 74, width: 30, height: 15 }, text: { content: '序号', style: { fontSize: 15, fill: { type: 'solid', color: { value: '#111827' } } } } },
      { id: 'st_b', type: 'Text', boundingBox: { x: 120, y: 74, width: 30, height: 15 }, text: { content: '序号', style: { fontSize: 15, fill: { type: 'solid', color: { value: '#111827' } } } } }
    ]
  };
  const doc = LayoutInfer.buildIR2Document(scene);
  const val = Validator.validateIR2(doc);
  assert.equal(val.valid, true);

  const findType = (n, tp) => n.type === tp ? n : (n.children || []).map(c => findType(c, tp)).find(Boolean);
  const stackNode = findType(doc.root, 'Stack');
  assert.ok(stackNode);
  assert.equal(stackNode.layout.width.mode, 'fixed');
  assert.equal(stackNode.layout.width.value, 30);

  const html = HtmlEmitter.emitHtmlDocument(doc);
  assert.doesNotMatch(html, /translate\(5px,\s*64px\)/);
  assert.match(html, /white-space:nowrap[^>]*>管理员</);
});

test('L1Extractor bakes inherited fill onto serialized SVG and skips masked stroke text duplicates', () => {
  const inheritedPath = makeMockEl('path', { id: 'cb_path', d: 'M0 0H16V16H0Z' }, [], { left: 10, top: 10, width: 16, height: 16 });
  inheritedPath.getBBox = () => ({ x: 10, y: 10, width: 16, height: 16 });
  inheritedPath.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  const whiteGroup = makeMockEl('g', { fill: 'white' }, [inheritedPath], { left: 10, top: 10, width: 16, height: 16 });

  const fillText = makeMockEl('path', { id: 't_fill', d: 'M40 10Q45 10 50 15M55 10Q60 15 65 20M70 10H80', fill: '#FFFFFF' }, [], { left: 40, top: 10, width: 40, height: 15 });
  fillText.getBBox = () => ({ x: 40, y: 10, width: 40, height: 15 });
  fillText.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  const maskStroke = makeMockEl('path', { id: 't_mask', mask: 'url(#stroke_1)', d: 'M40 10Q45 10 50 15M55 10Q60 15 65 20M70 10H80', fill: '#FFFFFF' }, [], { left: 40, top: 10, width: 40, height: 15 });
  maskStroke.getBBox = () => ({ x: 40, y: 10, width: 40, height: 15 });
  maskStroke.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });

  const rootSvg = {
    tagName: 'svg',
    children: [whiteGroup, fillText, maskStroke],
    ownerDocument: {
      defaultView: {
        getComputedStyle: (el) => {
          if (el === inheritedPath) return { display: 'block', visibility: 'visible', opacity: '1', fill: 'rgb(255, 255, 255)', stroke: 'none' };
          return { display: 'block', visibility: 'visible', opacity: '1', fill: '#FFFFFF', stroke: 'none' };
        },
        XMLSerializer: class {
          serializeToString(node) {
            const f = node.getAttribute?.('fill');
            return `<path${f ? ` fill="${f}"` : ''} d="M0 0"/>`;
          }
        }
      }
    },
    getAttribute(k) { return k === 'width' ? '120' : k === 'height' ? '40' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 120, height: 40 }; },
    querySelectorAll() { return []; },
    querySelector() { return null; }
  };

  const scene = L1Extractor.extractL1Scene(rootSvg);
  const textNodes = scene.flatNodes.filter(n => n.type === 'Text');
  assert.equal(textNodes.length, 1);
  const vec = scene.flatNodes.find(n => n.type === 'Vector');
  assert.ok(vec);
  assert.match(scene.assets[vec.media.assetId].content, /fill="(white|rgb\(255, 255, 255\))"/);

  // wrapStandaloneSvg preserves <style> blocks (e.g. Adobe Illustrator .st0 classes)
  const mockStyleEl = { tagName: 'style', outerHTML: '<style>.st0{fill:#38BDF8;}</style>' };
  const mockSvgWithStyle = {
    querySelectorAll(sel) { return sel === 'style' ? [mockStyleEl] : []; },
    querySelector() { return null; },
    ownerDocument: { defaultView: { XMLSerializer: class { serializeToString(el) { return el.outerHTML || ''; } } } }
  };
  const wrappedStyleSvg = L1Extractor.wrapStandaloneSvg('<path class="st0" d="M0 0"/>', { x: 0, y: 0, width: 20, height: 20 }, mockSvgWithStyle, 'svg_st');
  assert.match(wrappedStyleSvg, /\.st0\{fill:#38BDF8;\}/);
});

test('L1Extractor splits multi-scale outlined text groups (4.2 + nm), keeps transformed pattern rects as Vector, and fitTextMetricsSync prioritizes glyph height', () => {
  // 1) Multi-scale <g>: large "4.2" (height=30) + small "nm" (height=11) must NOT merge into 1 Text node
  const p4 = makeMockEl('path', { id: 'p4', d: 'M10 10Q15 10 20 40Z M24 34H28V40Z M32 10Q40 10 48 40Z', fill: '#3B82F6' }, [], { left: 10, top: 10, width: 42, height: 30 });
  p4.getBBox = () => ({ x: 10, y: 10, width: 42, height: 30 });
  p4.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  const pNm = makeMockEl('path', { id: 'pnm', d: 'M64 26Q68 26 70 37Z M72 26Q76 26 78 37Z M80 26Q84 26 86 37Z', fill: '#3B82F6' }, [], { left: 64, top: 26, width: 22, height: 11 });
  pNm.getBBox = () => ({ x: 64, y: 26, width: 22, height: 11 });
  pNm.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  const mixedG = makeMockEl('g', { id: 'mixed_42nm' }, [p4, pNm], { left: 10, top: 10, width: 76, height: 30 });

  // 2) Transformed <pattern> rect (e.g. sprite/lamp icon) must stay Vector rather than untiled Box
  const patImg = makeMockEl('image', { href: 'data:image/png;base64,AAAA', transform: 'translate(-0.5 0) scale(0.01)' }, [], { left: 0, top: 0, width: 10, height: 10 });
  const patEl = makeMockEl('pattern', { id: 'pat_lamp', width: '1', height: '1' }, [patImg], { left: 0, top: 0, width: 10, height: 10 });
  patEl.querySelector = (s) => (s === 'image' ? patImg : null);
  const lampRect = makeMockEl('rect', { id: 'lamp_rect', x: '10', y: '50', width: '64', height: '64', fill: 'url(#pat_lamp)' }, [], { left: 10, top: 50, width: 64, height: 64 });
  lampRect.getBBox = () => ({ x: 10, y: 50, width: 64, height: 64 });
  lampRect.getScreenCTM = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });

  const rootSvg = {
    tagName: 'svg',
    children: [mixedG, lampRect],
    ownerDocument: {
      defaultView: {
        getComputedStyle: (el) => {
          if (el === lampRect) return { display: 'block', visibility: 'visible', opacity: '1', fill: 'url("#pat_lamp")', stroke: 'none' };
          return { display: 'block', visibility: 'visible', opacity: '1', fill: '#3B82F6', stroke: 'none' };
        },
        XMLSerializer: class { serializeToString() { return '<rect fill="url(#pat_lamp)"/>'; } }
      }
    },
    getAttribute(k) { return k === 'width' ? '200' : k === 'height' ? '140' : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 200, height: 140 }; },
    querySelectorAll() { return []; },
    querySelector(sel) { return sel.includes('pat_lamp') ? patEl : null; }
  };

  const scene = L1Extractor.extractL1Scene(rootSvg);
  const textNodes = scene.flatNodes.filter(n => n.type === 'Text');
  assert.equal(textNodes.length, 2);
  assert.ok(textNodes[0].text.style.fontSize > textNodes[1].text.style.fontSize * 1.5);
  const lampVec = scene.flatNodes.find(n => n.type === 'Vector' && n.boundingBox.width === 64);
  assert.ok(lampVec, 'Transformed pattern rect must remain Vector');

  // 3) Missing space in OCR ("07-2514:30") must NOT inflate fontSize beyond glyph height
  const fitTight = VlmBridge.fitTextMetricsSync(
    (fs) => ({ actualBoundingBoxAscent: fs * 0.8, actualBoundingBoxDescent: fs * 0.15, width: fs * 5.2 }),
    '07-2514:30',
    { width: 92, height: 13.5 },
    null,
    null
  );
  assert.ok(fitTight.fontSize >= 13 && fitTight.fontSize <= 15);
});

test('StyleParser parses blur-before-offset, feFlood, innerShadow, and ignores SourceAlpha hardAlpha; LayoutInfer preserves Row centering intent', () => {
  // 1) Blur-before-offset + feFlood + SourceAlpha hardAlpha (alpha=127 must be ignored)
  const filterDrop = makeMockEl('filter', { id: 'f_drop' }, [
    makeMockEl('feFlood', { 'flood-opacity': '0', result: 'BackgroundImageFix' }),
    makeMockEl('feColorMatrix', { in: 'SourceAlpha', type: 'matrix', values: '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0', result: 'hardAlpha' }),
    makeMockEl('feGaussianBlur', { stdDeviation: '4' }),
    makeMockEl('feOffset', { dy: '6' }),
    makeMockEl('feFlood', { 'flood-color': '#0F172A', 'flood-opacity': '0.45' }),
    makeMockEl('feBlend', { mode: 'normal', in2: 'BackgroundImageFix', result: 'effect1_dropShadow' })
  ]);
  const parsedDrop = StyleParser.parseSvgFilterDef(filterDrop);
  assert.equal(parsedDrop.filters.length, 0);
  assert.equal(parsedDrop.shadows.length, 1);
  assert.equal(parsedDrop.shadows[0].type, 'drop');
  assert.equal(parsedDrop.shadows[0].y, 6);
  assert.equal(parsedDrop.shadows[0].blur, 8);
  assert.match(parsedDrop.shadows[0].color.value, /rgba\(15,\s*23,\s*42,\s*0\.45\)|#0F172A/i);

  // 2) Inner shadow detection via arithmetic composite
  const filterInner = makeMockEl('filter', { id: 'f_inner' }, [
    makeMockEl('feOffset', { dy: '2' }),
    makeMockEl('feGaussianBlur', { stdDeviation: '3' }),
    makeMockEl('feComposite', { in2: 'SourceAlpha', operator: 'arithmetic', k2: '-1', k3: '1' }),
    makeMockEl('feColorMatrix', { type: 'matrix', values: '0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 0.2 0' })
  ]);
  const parsedInner = StyleParser.parseSvgFilterDef(filterInner);
  assert.equal(parsedInner.shadows.length, 1);
  assert.equal(parsedInner.shadows[0].type, 'inner');
  assert.equal(parsedInner.shadows[0].blur, 6);

  // 3) Row centering intent preserved when sibling icon center differs by ~6px
  const scene = {
    viewport: { width: 320, height: 100 },
    assets: { a_lamp: { kind: 'svg', content: '<svg/>' }, a_btn: { kind: 'svg', content: '<svg/>' } },
    flatNodes: [
      { id: 'card_bg', type: 'Box', name: 'Card', boundingBox: { x: 0, y: 0, width: 320, height: 100 }, style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] }, paintOrder: 0 },
      { id: 'lamp', type: 'Vector', name: 'Lamp', boundingBox: { x: 16, y: 12, width: 70, height: 70 }, assetId: 'a_lamp', paintOrder: 1 },
      { id: 'lbl', type: 'Text', name: 'Label', boundingBox: { x: 104, y: 40, width: 56, height: 22 }, text: { content: '艉灯', style: { fontSize: 16, fontWeight: 500, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }, paintOrder: 2 },
      { id: 'btn', type: 'Vector', name: 'PowerBtn', boundingBox: { x: 264, y: 32, width: 36, height: 36 }, assetId: 'a_btn', paintOrder: 3 }
    ]
  };
  const doc = LayoutInfer.buildIR2Document(scene);
  const root = doc.root;
  assert.equal(root.type, 'Row');
  assert.equal(root.layout.alignItems, 'center');

  // 4) Single-child container must not throw TDZ ReferenceError & 3-column divided Row must distribute equally
  const sceneDiv3 = {
    viewport: { width: 360, height: 140 },
    flatNodes: [
      { id: 'bg', type: 'Box', name: 'Card', boundingBox: { x: 0, y: 0, width: 360, height: 140 }, style: { fills: [{ type: 'solid', color: { value: '#111827' } }] }, paintOrder: 0 },
      { id: 'pill_box', type: 'Box', name: 'Pill', boundingBox: { x: 16, y: 12, width: 60, height: 24 }, style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] }, paintOrder: 1 },
      { id: 'pill_txt', type: 'Text', name: 'PillTxt', boundingBox: { x: 30, y: 16, width: 32, height: 16 }, text: { content: '标题', style: { fontSize: 12, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }, paintOrder: 2 },
      // 3-column row separated by 2 vertical dividers
      { id: 'c1_l', type: 'Text', boundingBox: { x: 16, y: 60, width: 40, height: 16 }, text: { content: '涌高', style: { fontSize: 12, fill: { type: 'solid', color: { value: '#94A3B8' } } } }, paintOrder: 3 },
      { id: 'c1_v', type: 'Text', boundingBox: { x: 16, y: 84, width: 48, height: 20 }, text: { content: '0.1 m', style: { fontSize: 16, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }, paintOrder: 4 },
      { id: 'd1', type: 'Divider', boundingBox: { x: 125, y: 60, width: 1, height: 44 }, style: { fills: [{ type: 'solid', color: { value: '#334155' } }] }, paintOrder: 5 },
      { id: 'c2_l', type: 'Text', boundingBox: { x: 140, y: 60, width: 40, height: 16 }, text: { content: '涌向', style: { fontSize: 12, fill: { type: 'solid', color: { value: '#94A3B8' } } } }, paintOrder: 6 },
      { id: 'c2_v', type: 'Text', boundingBox: { x: 140, y: 84, width: 44, height: 20 }, text: { content: 'ENE', style: { fontSize: 16, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }, paintOrder: 7 },
      { id: 'd2', type: 'Divider', boundingBox: { x: 235, y: 60, width: 1, height: 44 }, style: { fills: [{ type: 'solid', color: { value: '#334155' } }] }, paintOrder: 8 },
      { id: 'c3_l', type: 'Text', boundingBox: { x: 250, y: 60, width: 56, height: 16 }, text: { content: '平均周期', style: { fontSize: 12, fill: { type: 'solid', color: { value: '#94A3B8' } } } }, paintOrder: 9 },
      { id: 'c3_v', type: 'Text', boundingBox: { x: 250, y: 84, width: 42, height: 20 }, text: { content: '3.5 s', style: { fontSize: 16, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }, paintOrder: 10 }
    ]
  };
  const docDiv3 = LayoutInfer.buildIR2Document(sceneDiv3);
  const findEqRow = (n) => (n?.type === 'Row' && n.children?.some(k => k.type === 'Divider')) ? n : (n?.children || []).map(findEqRow).find(Boolean);
  const eqRow = findEqRow(docDiv3.root);
  assert.ok(eqRow, '3-column divided row must be recognized');
  assert.equal(eqRow.layout.width.mode, 'fill');
  assert.ok(!eqRow.layout.margin?.right, '3-column divided row must not receive trailing right margin');
  const eqCols = eqRow.children.filter(c => c.type === 'Column');
  assert.equal(eqCols.length, 3);
  assert.ok(eqCols.every(c => c.layout.width?.mode === 'fill' && c.layout.width?.weight >= 1));

  // 5) Asymmetric sidebar (200px) + Divider + wide content (600px) must NOT be stretched into 50%/50%
  const sceneSidebar = {
    viewport: { width: 900, height: 300 },
    flatNodes: [
      { id: 'nav_bg', type: 'Box', boundingBox: { x: 0, y: 0, width: 200, height: 50 }, style: { fills: [{ type: 'solid', color: { value: '#DBEAFE' } }] }, paintOrder: 0 },
      { id: 'nav_txt', type: 'Text', boundingBox: { x: 20, y: 15, width: 120, height: 20 }, text: { content: 'Language & Theme', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#1E293B' } } } }, paintOrder: 1 },
      { id: 'v_div', type: 'Divider', boundingBox: { x: 200, y: 0, width: 1, height: 300 }, style: { fills: [{ type: 'solid', color: { value: '#CBD5E1' } }] }, paintOrder: 2 },
      { id: 'main_card', type: 'Box', boundingBox: { x: 240, y: 20, width: 620, height: 240 }, style: { fills: [{ type: 'solid', color: { value: '#FFFFFF' } }] }, paintOrder: 3 },
      { id: 'main_title', type: 'Text', boundingBox: { x: 264, y: 40, width: 100, height: 22 }, text: { content: 'Language', style: { fontSize: 18, fill: { type: 'solid', color: { value: '#0F172A' } } } }, paintOrder: 4 }
    ]
  };
  const docSidebar = LayoutInfer.buildIR2Document(sceneSidebar);
  const navNode = docSidebar.root.children.find(c => c.id === 'nav_bg');
  assert.ok(navNode);
  assert.notEqual(navNode.layout.width?.mode, 'fill', '200px sidebar must not be stretched to 50% fill');

  // 6) Single-child overflowing container must cleanly promote to Stack without TDZ ReferenceError
  const sceneOverflowSingle = {
    viewport: { width: 200, height: 100 },
    flatNodes: [
      { id: 'box1', type: 'Box', boundingBox: { x: 0, y: 0, width: 200, height: 100 }, style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] }, paintOrder: 0 },
      { id: 'ov_txt', type: 'Text', boundingBox: { x: 20, y: -6, width: 160, height: 24 }, text: { content: 'Protruding', style: { fontSize: 16, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }, paintOrder: 1 }
    ]
  };
  const docOverflowSingle = LayoutInfer.buildIR2Document(sceneOverflowSingle);
  assert.equal(docOverflowSingle.root.children[0].type, 'Stack');
  assert.equal(docOverflowSingle.root.children[0].children[0].layout.inset.top, -6);

  // 7) StyleParser parses per-corner radii on <path> (e.g. top-rounded 24, bottom-square 0)
  const topRoundedPath = makeMockEl('path', {
    d: 'M0 24 C0 10.745 10.745 0 24 0 H176 C189.255 0 200 10.745 200 24 V260 H0 V24 Z'
  });
  topRoundedPath.getBBox = () => ({ x: 0, y: 0, width: 200, height: 260 });
  const crAsym = StyleParser.parseCornerRadius(topRoundedPath, { x: 0, y: 0, width: 200, height: 260 });
  assert.deepEqual(crAsym, { topLeft: 24, topRight: 24, bottomRight: 0, bottomLeft: 0 });
});

test('Multi-line wrapped outlined text fits single-line fontSize without inflation and handles malformed inputs safely', () => {
  // 1) 2-line wrapped paragraph WITHOUT newline characters in OCR/VLM text
  const paragraph = 'App将立即重启并返回登录页，重启期间页面不可操作。本机保存的网关连接、显示设置与报警历史不会被清除。';
  const measureCjk = (fs, _fw, str) => ({
    actualBoundingBoxAscent: fs * 0.85,
    actualBoundingBoxDescent: fs * 0.15,
    actualBoundingBoxLeft: 0,
    actualBoundingBoxRight: String(str).length * fs * 0.96,
    width: String(str).length * fs * 0.96
  });
  const fitTwoLine = VlmBridge.fitTextMetricsSync(
    measureCjk,
    paragraph,
    { width: 380, height: 34 },
    null,
    null
  );
  assert.ok(fitTwoLine.fontSize >= 12 && fitTwoLine.fontSize <= 16, `Expected ~14px, got ${fitTwoLine.fontSize}`);
  assert.ok(fitTwoLine.lineHeight.value >= 15 && fitTwoLine.lineHeight.value <= 24, `Expected reasonable lineHeight, got ${fitTwoLine.lineHeight.value}`);

  // 2) 3-line wrapped paragraph WITHOUT newline characters
  const longPara = paragraph + '请确认是否继续执行当前重启操作。';
  const fitThreeLine = VlmBridge.fitTextMetricsSync(
    measureCjk,
    longPara,
    { width: 320, height: 54 },
    null,
    null
  );
  assert.ok(fitThreeLine.fontSize >= 12 && fitThreeLine.fontSize <= 16, `Expected ~14px for 3-line, got ${fitThreeLine.fontSize}`);

  // 3) Defensive exception-safety on malformed / throwing inputs
  assert.doesNotThrow(() => {
    const r1 = VlmBridge.fitTextMetricsSync(null, null, null);
    assert.ok(Number.isFinite(r1.fontSize) && r1.fontSize >= 8);
    const r2 = VlmBridge.fitTextMetricsSync(() => { throw new Error('boom'); }, 'test', { width: 0, height: -5 });
    assert.ok(Number.isFinite(r2.fontSize) && r2.fontSize >= 8);
  });

  // 4) L1Extractor.estimateOutlinedFontSize detects multi-line subpath bands in outlined <path>
  // Two horizontal lines of glyphs: line 1 at y=[2..14], line 2 at y=[22..34], total box height = 34
  const line1 = Array.from({ length: 12 }, (_, idx) => {
    const x = idx * 24;
    return `M${x} 2H${x + 12}V14H${x}ZM${x + 2} 5H${x + 10}V11H${x + 2}Z`;
  }).join('');
  const line2 = Array.from({ length: 10 }, (_, idx) => {
    const x = idx * 24;
    return `M${x} 22H${x + 12}V34H${x}ZM${x + 2} 25H${x + 10}V31H${x + 2}Z`;
  }).join('');
  const estMulti = L1Extractor.estimateOutlinedFontSize({ x: 0, y: 2, width: 300, height: 32 }, line1 + line2);
  assert.ok(estMulti >= 12 && estMulti <= 16, `Expected ~14px for 2-line path, got ${estMulti}`);

  // Malformed inputs to estimateOutlinedFontSize must not throw
  assert.equal(L1Extractor.estimateOutlinedFontSize(null, null), 14);
  assert.doesNotThrow(() => L1Extractor.estimateOutlinedFontSize({ width: 100, height: 14 }, 'M10 10 L bad NaN'));
});
