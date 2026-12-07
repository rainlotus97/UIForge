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
  assert.equal(textNode.text.style.fontSize, 11);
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
