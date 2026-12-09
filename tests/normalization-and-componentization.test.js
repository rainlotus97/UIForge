const test = require('node:test');
const assert = require('node:assert/strict');

const LayoutNormalizer = require('../packages/ir2-core/layout-normalizer');
const L1Extractor = require('../packages/ir2-core/l1-extractor');
const LayoutInfer = require('../packages/ir2-core/layout-infer');
const VlmBridge = require('../packages/ir2-core/vlm-bridge');
const HtmlEmitter = require('../packages/emitters/html-emitter');
const ArkUiEmitter = require('../packages/emitters/arkui-emitter');
const SwiftUiEmitter = require('../packages/emitters/swiftui-emitter');
const ComposeEmitter = require('../packages/emitters/compose-emitter');
const HandoffEmitter = require('../packages/emitters/handoff-emitter');

test('LayoutNormalizer compensates Text line-box overhang, normalizes symmetric padding, and conserves vertical budget', () => {
  const root = {
    id: 'card_1',
    type: 'Column',
    layout: {
      boundingBox: { x: 0, y: 0, width: 240, height: 80 },
      padding: { top: 15, right: 17, bottom: 19, left: 15 },
      gap: 12
    },
    children: [
      {
        id: 't1',
        type: 'Text',
        _inkHeight: 14,
        layout: { boundingBox: { x: 15, y: 15, width: 100, height: 14 } },
        text: { content: 'Title', style: { fontSize: 16, lineHeight: { value: 22, unit: 'px' } } }
      },
      {
        id: 't2',
        type: 'Text',
        _inkHeight: 12,
        layout: { boundingBox: { x: 15, y: 41, width: 140, height: 12 } },
        text: { content: 'Subtitle', style: { fontSize: 14, lineHeight: { value: 20, unit: 'px' } } }
      }
    ]
  };

  const { baseUnit } = LayoutNormalizer.normalizeContainerBudgets(root);
  assert.ok([2, 4, 8].includes(baseUnit));

  // Symmetric left/right normalized
  assert.equal(root.layout.padding.left, root.layout.padding.right);
  // Symmetric top/bottom after line-box overhang compensation
  assert.equal(root.layout.padding.top, root.layout.padding.bottom);

  // Total vertical budget must not blow up parentBox.height (80px)
  const usedH =
    root.layout.padding.top +
    root.layout.padding.bottom +
    root.children[0].text.style.lineHeight.value +
    root.children[1].text.style.lineHeight.value +
    root.layout.gap;
  assert.ok(usedH <= 80, `Expected usedH (${usedH}) <= 80`);
});

test('LayoutInfer promotes small closed filled Vector containing a child to Box and preserves rootBackground', () => {
  const l1Scene = {
    viewport: { width: 320, height: 120 },
    assets: {},
    rootBackground: [{ type: 'solid', color: { value: '#0F172A' } }],
    flatNodes: [
      {
        id: 'tag_bg',
        type: 'Vector',
        _isClosedFillShape: true,
        boundingBox: { x: 16, y: 16, width: 56, height: 14 },
        style: {
          fills: [{ type: 'solid', color: { value: '#2563EB' } }],
          borderRadius: { topLeft: 4, topRight: 4, bottomRight: 4, bottomLeft: 4 }
        },
        media: { assetId: 'unused_vec' }
      },
      {
        id: 'T1',
        type: 'Text',
        boundingBox: { x: 22, y: 18, width: 40, height: 10 },
        text: {
          content: 'LIVE',
          style: { fontSize: 10, fontWeight: 600, fill: { type: 'solid', color: { value: '#FFFFFF' } } }
        }
      }
    ]
  };

  const doc = LayoutInfer.buildIR2Document(l1Scene);
  assert.equal(doc.root.style?.fills?.[0]?.color?.value, '#0F172A');

  const tagNode = doc.root.children.find(c => c.id === 'tag_bg');
  assert.ok(tagNode, 'tag_bg should remain in tree');
  assert.notEqual(tagNode.type, 'Vector', 'tag_bg should be promoted from Vector to container');
  assert.equal(tagNode.style?.fills?.[0]?.color?.value, '#2563EB');
});

test('Emitters output lineHeight on all 4 platforms and mark Canvas as untrusted_visual', () => {
  const doc = {
    schemaVersion: '2.2.0',
    meta: { viewport: { width: 320, height: 200 }, designBaseUnitPx: 4 },
    tokens: { colors: [], typography: [] },
    assets: {},
    states: [],
    transitions: [],
    root: {
      id: 'root',
      type: 'Column',
      layout: {
        boundingBox: { x: 0, y: 0, width: 320, height: 200 },
        width: { mode: 'fill' },
        height: { mode: 'hug' },
        padding: { top: 16, right: 16, bottom: 16, left: 16 },
        gap: 12
      },
      children: [
        {
          id: 'title_txt',
          type: 'Text',
          layout: { boundingBox: { x: 16, y: 16, width: 200, height: 24 }, width: { mode: 'hug' }, height: { mode: 'hug' } },
          text: {
            content: 'Metrics',
            style: { fontSize: 16, lineHeight: { value: 24, unit: 'px' }, fontWeight: 600, fill: { type: 'solid', color: { value: '#FFFFFF' } } }
          }
        },
        {
          id: 'chart_area',
          type: 'Canvas',
          name: 'chart_line',
          layout: { boundingBox: { x: 16, y: 52, width: 288, height: 120 }, width: { mode: 'fill' }, height: { mode: 'fixed', value: 120 } },
          meta: { renderMode: 'rasterize_full', trustLevel: 'untrusted_visual', canvasHint: 'Line chart — draw via Canvas' }
        }
      ]
    }
  };

  const ark = ArkUiEmitter.emitArkUI(doc, { scaleMode: 'proportional', componentScale: true });
  assert.match(ark, /\.lineHeight\(24\)/);
  assert.match(ark, /\[AI_UNTRUSTED_VISUAL\]/);
  assert.match(ark, /Canvas\(this\.canvasCtx_chart_area\)/);
  assert.match(ark, /\.onAreaChange/);

  const swift = SwiftUiEmitter.emitSwiftUI(doc);
  assert.match(swift, /\.lineSpacing\(8\)/);
  assert.match(swift, /\[AI_UNTRUSTED_VISUAL\]/);
  assert.match(swift, /Canvas \{ context, size in/);

  const compose = ComposeEmitter.emitCompose(doc);
  assert.match(compose, /lineHeight = 24\.sp/);
  assert.match(compose, /\[AI_UNTRUSTED_VISUAL\]/);
  assert.match(compose, /Canvas\(modifier =/);

  const html = HtmlEmitter.emitHtmlDocument(doc);
  assert.match(html, /line-height:\s*24px/);
  assert.match(html, /data-trust="untrusted_visual"/);

  const handoff = HandoffEmitter.emitAgentHandoff(doc);
  assert.match(handoff, /不可信 Canvas/);
  assert.match(handoff, /24px/);
});

test('Repeater folding, Pre-Handoff rules, and emitCompactBlueprint reduce AI token payload', () => {
  const mkItem = (idx, label) => ({
    id: `item_${idx}`,
    type: 'Row',
    layout: { boundingBox: { x: 0, y: idx * 40, width: 200, height: 32 }, width: { mode: 'fill' }, height: { mode: 'hug' } },
    children: [
      {
        id: `lbl_${idx}`,
        type: 'Text',
        layout: { boundingBox: { x: 8, y: idx * 40 + 6, width: 80, height: 20 } },
        text: { content: label, style: { fontSize: 14, lineHeight: { value: 20, unit: 'px' }, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }
      }
    ]
  });

  const doc = {
    schemaVersion: '2.2.0',
    meta: { viewport: { width: 200, height: 160 }, designBaseUnitPx: 4 },
    tokens: { colors: [], typography: [] },
    assets: {},
    states: [],
    transitions: [],
    root: {
      id: 'list_col',
      type: 'Column',
      layout: { boundingBox: { x: 0, y: 0, width: 200, height: 160 }, gap: 8 },
      children: [mkItem(0, 'A'), mkItem(1, 'B'), mkItem(2, 'C')]
    }
  };

  const repeaters = LayoutNormalizer.foldRepeatedSubtrees(doc.root);
  assert.equal(repeaters.length, 1);
  assert.equal(repeaters[0].itemCount, 3);
  doc.meta.repeaters = repeaters;

  doc.componentContract = LayoutNormalizer.annotateComponentContracts(doc, {
    componentName: 'MetricList',
    rules: {
      nodes: {
        lbl_0: { dataRole: 'dynamic_value', propName: 'metricTitle' }
      }
    }
  });

  assert.ok(doc.componentContract.props.some(p => p.name === 'metricTitle'));
  assert.ok(doc.componentContract.callbacks.some(c => c.name.includes('item_click')));

  const bp = HandoffEmitter.emitCompactBlueprint(doc);
  // Folded non-template duplicates (item_1, item_2) should be omitted from blueprint tree
  assert.equal(bp.tree.children.length, 1);
  assert.equal(bp.tree.children[0].id, 'item_0');
  assert.equal(bp.tree.boundingBox, undefined);
});

test('VlmBridge.computeTightTruthViewBox strips white artboard background and tight-crops to component bounds', () => {
  const rawSvg = `<svg width="400" height="300" style="background:#ffffff" viewBox="0 0 400 300">
    <rect x="0" y="0" width="400" height="300" fill="#ffffff"/>
    <rect x="40" y="30" width="200" height="100" rx="12" fill="#1E293B"/>
  </svg>`;
  const flatNodes = [
    { id: 'bg', type: 'Box', boundingBox: { x: 0, y: 0, width: 400, height: 300 }, style: { fills: [{ type: 'solid', color: { value: '#FFFFFF' } }] } },
    { id: 'card', type: 'Box', boundingBox: { x: 40, y: 30, width: 200, height: 100 }, style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] } }
  ];

  const { svg, cropBox } = VlmBridge.computeTightTruthViewBox(rawSvg, flatNodes, { width: 400, height: 300 }, {
    stripArtboardBg: true,
    tightCrop: true
  });

  assert.ok(!svg.includes('fill="#ffffff"'), 'Artboard white rect should be stripped');
  assert.equal(cropBox.x, 38);
  assert.equal(cropBox.y, 28);
  assert.equal(cropBox.width, 204);
  assert.equal(cropBox.height, 104);
});

test('L1Extractor.isRectLikePath rejects wavy chart area-fill paths so charts never turn into flat blue Boxes', () => {
  const chartAreaPath = 'M52,291 L120,275 L200,305 L280,260 L360,295 L416,285 L416,345 L52,345 Z';
  const box = { x: 52, y: 260, width: 364, height: 85 };
  assert.equal(L1Extractor.isRectLikePath(chartAreaPath, box), false);

  const relativeWavePath = 'M0,40 l40,-20 l40,15 l40,-30 l0,45 l-120,0 z';
  assert.equal(L1Extractor.isRectLikePath(relativeWavePath, { x: 0, y: 5, width: 120, height: 45 }), false);

  const bezierSocArea = 'M50,200 C120,250 180,260 250,180 C320,120 380,100 420,90 L420,280 L50,280 Z';
  assert.equal(L1Extractor.isRectLikePath(bezierSocArea, { x: 50, y: 90, width: 370, height: 190 }), false);
});

test('LayoutInfer separates vertical scrollbar as overlay and infers row-by-row layout instead of column-by-column', () => {
  const flatNodes = [
    {
      id: 'scrollbar',
      type: 'Box',
      boundingBox: { x: 444, y: 61, width: 8, height: 277 },
      style: { fills: [{ type: 'solid', color: { value: 'rgba(255,255,255,0.05)' } }] }
    }
  ];
  for (let i = 0; i < 4; i++) {
    const y = 77 + i * 38;
    flatNodes.push(
      {
        id: `label_${i}`,
        type: 'Text',
        boundingBox: { x: 44, y: y + 8, width: 110, height: 14 },
        text: { content: `Metric ${i}`, style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }
      },
      {
        id: `val_box_${i}`,
        type: 'Box',
        boundingBox: { x: 216, y, width: 220, height: 32 },
        style: { fills: [{ type: 'solid', color: { value: 'rgba(255,255,255,0.1)' } }] }
      },
      {
        id: `val_txt_${i}`,
        type: 'Text',
        boundingBox: { x: 233, y: y + 10, width: 26, height: 12 },
        text: { content: `${748 + i}`, style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }
      }
    );
  }

  const doc = LayoutInfer.buildIR2Document({ viewport: { width: 460, height: 400 }, assets: {}, flatNodes });
  const rows = (doc.root.children || []).filter(c => c.type === 'Row');
  const grid = (doc.root.children || []).find(c => c.type === 'Grid');
  const isRowByRow = rows.length === 4 || (grid && grid.layout?.grid?.templateColumns?.length === 2 && grid.children?.length === 8);
  assert.ok(isRowByRow, `Expected 4 row-by-row Rows or 2-col 4-row Grid, got ${(doc.root.children || []).map(c => c.type).join(',')}`);
  const scrollbarNode = (doc.root.children || []).find(c => c.id === 'scrollbar');
  assert.equal(scrollbarNode, undefined);
  assert.equal(doc.root.layout.scrollDirection, 'vertical');
  if (grid) {
    assert.equal(grid.layout.alignItems, 'center');
    const firstValBox = grid.children.find(c => c.id === 'val_box_0');
    assert.equal(firstValBox?.layout?.alignItems, 'center');
    assert.equal(firstValBox?.layout?.padding?.top || 0, 0);
    assert.equal(firstValBox?.layout?.padding?.bottom || 0, 0);
  }
});

test('L1Extractor rejects small triangle arrow from Box, VlmBridge avoids false bold, and tall single-child header aligns start', () => {
  const arrowD = 'M 0 0 L 12 0 L 6 8 Z';
  assert.equal(L1Extractor.isRectLikePath(arrowD, { width: 12, height: 8 }), false);

  const measureFn = (fs, fw, str) => ({
    actualBoundingBoxAscent: fs * 0.78,
    actualBoundingBoxDescent: fs * 0.14,
    actualBoundingBoxLeft: 0,
    actualBoundingBoxRight: str.length * fs * (fw >= 600 ? 0.96 : 0.92),
    width: str.length * fs * (fw >= 600 ? 0.96 : 0.92)
  });
  const densityProbeFn = (fs, fw, str) => ({
    mh: fs * 0.92,
    mw: str.length * fs * 0.92,
    density: fw === 400 ? 0.22 : (fw === 500 ? 0.26 : 0.34)
  });
  // Even with slightly higher svgDensity (0.24 vs 0.22), Regular 400 should not jump to 600
  const fitted = VlmBridge.fitTextMetricsSync(measureFn, '船舶信息', { width: 68, height: 17 }, densityProbeFn, 0.24);
  assert.equal(fitted.fontWeight, 400);

  // Tall header glow box (200x80) with left-aligned title (x=24, w=148 -> leftGap=24, rightGap=28)
  const doc = LayoutInfer.buildIR2Document({
    viewport: { width: 460, height: 300 },
    assets: {},
    flatNodes: [
      { id: 'card', type: 'Box', boundingBox: { x: 0, y: 0, width: 460, height: 300 }, style: { fills: [{ type: 'solid', color: { value: '#111827' } }] } },
      { id: 'glow_hdr', type: 'Box', boundingBox: { x: 0, y: 0, width: 200, height: 80 }, style: { fills: [{ type: 'solid', color: { value: '#1D4ED8' } }] } },
      { id: 'title', type: 'Text', boundingBox: { x: 24, y: 28, width: 148, height: 24 }, text: { content: '12h告警统计', style: { fontSize: 22, fontWeight: 400, lineHeight: { value: 28, unit: 'px' }, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } },
      { id: 'body', type: 'Box', boundingBox: { x: 24, y: 100, width: 412, height: 180 }, style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }] } }
    ]
  });
  const card = (doc.root.children || []).find(c => c.id === 'card') || doc.root;
  const hdr = (card.children || []).find(c => c.id === 'glow_hdr');
  assert.equal(hdr?.layout?.justifyContent, 'start');
});

test('LayoutNormalizer keeps segmented tab pill inside outer capsule and HandoffEmitter emits Canvas chartMeta', () => {
  // Segmented Tab Capsule: outer 40px, inner active pill 34px
  const tabDoc = LayoutInfer.buildIR2Document({
    viewport: { width: 400, height: 80 },
    assets: {},
    flatNodes: [
      { id: 'tab_outer', type: 'Box', boundingBox: { x: 20, y: 20, width: 360, height: 40 }, style: { fills: [{ type: 'solid', color: { value: '#1F2937' } }], border: { all: { width: 1, style: 'solid', paint: { type: 'solid', color: { value: '#374151' } } } }, borderRadius: 20 } },
      { id: 'tab_active', type: 'Box', boundingBox: { x: 23, y: 23, width: 175, height: 34 }, style: { fills: [{ type: 'solid', color: { value: '#4B5563' } }], borderRadius: 17 } },
      { id: 'tab_t1', type: 'Text', boundingBox: { x: 74, y: 31, width: 72, height: 18 }, text: { content: '船舶信息', style: { fontSize: 16, fontWeight: 400, lineHeight: { value: 21, unit: 'px' }, fill: { type: 'solid', color: { value: '#FFFFFF' } } } } },
      { id: 'tab_t2', type: 'Text', boundingBox: { x: 250, y: 31, width: 90, height: 18 }, text: { content: '气象预告图', style: { fontSize: 16, fontWeight: 400, lineHeight: { value: 21, unit: 'px' }, fill: { type: 'solid', color: { value: '#D1D5DB' } } } } }
    ]
  });
  const outer = tabDoc.root.children[0];
  assert.equal(outer.layout.height?.mode, 'fixed');
  assert.equal(outer.layout.height?.value, 40);
  const pill = outer.children.find(c => c.id === 'tab_active');
  assert.ok(pill?.layout?.height?.mode === 'fill' || pill?.layout?.height?.value === 34);
  assert.equal(pill?.layout?.minHeight, undefined);

  // Canvas chartMeta in compact blueprint
  const chartDoc = LayoutInfer.buildIR2Document({
    viewport: { width: 460, height: 300 },
    assets: { chart_asset: { id: 'chart_asset', kind: 'svg', content: '<svg></svg>' } },
    flatNodes: [
      {
        id: 'chart_1',
        type: 'Canvas',
        boundingBox: { x: 20, y: 60, width: 420, height: 220 },
        assetId: 'chart_asset',
        chartMeta: { chartKind: 'bar_or_stacked_bar', axisTicks: 6, dataBarsCount: 24, seriesColors: ['#EF4444', '#F97316'] },
        canvasHint: '数据图表区域（bar_or_stacked_bar）'
      }
    ]
  });
  const bp = HandoffEmitter.emitCompactBlueprint(chartDoc);
  const cv = bp.tree.children[0];
  assert.equal(cv.type, 'Canvas');
  assert.equal(cv.assetPath, 'assets/chart_asset.svg');
  assert.equal(cv.chartMeta?.chartKind, 'bar_or_stacked_bar');
  assert.deepEqual(cv.chartMeta?.seriesColors, ['#EF4444', '#F97316']);

  const skillMd = HandoffEmitter.emitAgentSkillMd(chartDoc);
  assert.ok(skillMd.includes('name: ir2-component-implementation'));
  assert.ok(skillMd.includes('ground-truth.png'));
  assert.ok(skillMd.includes('blueprint-ir2-lite.json'));
  assert.ok(skillMd.includes('assets/*.svg'));

  const Validator = require('../packages/ir2-core/validator');
  const badDoc = JSON.parse(JSON.stringify(chartDoc));
  badDoc.root.layout.boundingBox.width = Number.NaN;
  badDoc.root.layout.gap = -4;
  const valRes = Validator.validateIR2(badDoc);
  assert.equal(valRes.valid, false);
  assert.ok(valRes.errors.some(e => e.includes('boundingBox')));
  assert.ok(valRes.errors.some(e => e.includes('layout.gap')));
});

test('LayoutInfer guards isStyledTwoEndRow on left-aligned banners and HtmlEmitter projects gradient border stops', () => {
  const flatNodes = [
    {
      id: 'card_1',
      type: 'Box',
      boundingBox: { x: 36, y: 36, width: 500, height: 100 },
      _paintOrder: 1,
      style: {
        fills: [{ type: 'solid', color: { value: '#202536' } }],
        border: {
          align: 'inside',
          all: {
            width: 2,
            style: 'solid',
            paint: {
              type: 'linearGradient',
              angle: 117,
              startPoint: { x: 0.047, y: -0.666 },
              endPoint: { x: 1.202, y: 2.307 },
              stops: [
                { color: { value: '#6C6F7F' }, position: 0 },
                { color: { value: '#0E1019' }, position: 1 }
              ]
            }
          }
        }
      }
    },
    {
      id: 'icon_box',
      type: 'Box',
      boundingBox: { x: 52, y: 52, width: 68, height: 68 },
      _paintOrder: 2,
      style: { fills: [{ type: 'solid', color: { value: 'rgba(73, 83, 101, 0.4)' } }] }
    },
    {
      id: 'T1',
      type: 'Text',
      boundingBox: { x: 181, y: 73, width: 262, height: 23 },
      _paintOrder: 3,
      text: { content: '请缩小海图级别查看气象', style: { fontSize: 22, fontWeight: 400, fill: { type: 'solid', color: { value: '#FFFFFF' } } } }
    }
  ];

  const doc = LayoutInfer.buildIR2Document({ viewport: { width: 584, height: 184 }, assets: {}, flatNodes });
  const card = doc.root.children[0];
  assert.notEqual(card.layout.justifyContent, 'space-between');
  assert.equal(card.layout.gap, 61);
  assert.ok((card.layout.padding?.right || 0) <= 20, `Expected small right padding, got ${card.layout.padding?.right}`);

  const HtmlEmitter = require('../packages/emitters/html-emitter');
  const html = HtmlEmitter.emitHtmlDocument(doc, { scaleMode: 'fixed' });
  assert.ok(html.includes('linear-gradient(117deg, #6C6F7F -2%, #0E1019 130%)'), 'Expected projected gradient border stops');

  // Vector nodes with style.fills/border must NOT paint CSS background-color/border behind their SVG
  const vecDoc = LayoutInfer.buildIR2Document({
    viewport: { width: 120, height: 48 },
    assets: {
      svg_x: { id: 'svg_x', kind: 'svg', content: '<svg viewBox="0 0 16 16"><path d="M2 2L14 14M14 2L2 14" stroke="#FFF"/></svg>', intrinsicSize: { width: 16, height: 16 } }
    },
    flatNodes: [
      {
        id: 'close_btn',
        type: 'Vector',
        boundingBox: { x: 80, y: 16, width: 16, height: 16 },
        _paintOrder: 1,
        media: { assetId: 'svg_x' },
        style: {
          fills: [{ type: 'solid', color: { value: '#FFFFFF' } }],
          border: { all: { width: 1, style: 'solid', paint: { type: 'solid', color: { value: '#FFFFFF' } } } }
        }
      }
    ]
  });
  const vecHtml = HtmlEmitter.emitHtmlDocument(vecDoc, { scaleMode: 'fixed' });
  const closeMatch = vecHtml.match(/data-ir-id="close_btn"[^>]*style="([^"]*)"/);
  assert.ok(closeMatch, 'Expected close_btn in HTML');
  assert.ok(!closeMatch[1].includes('background-color'), `Vector must not emit background-color, got: ${closeMatch[1]}`);
  assert.ok(!closeMatch[1].includes('border:'), `Vector must not emit border, got: ${closeMatch[1]}`);
});

test('LayoutInfer keeps full-width Row separate from 2-col Divider Row and keeps inline unit inside Column cell', () => {
  const flatNodes = [
    { id: 'c1', type: 'Box', boundingBox: { x: 0, y: 0, width: 388, height: 120 }, _paintOrder: 1, style: { fills: [{ type: 'solid', color: { value: '#181C2A' } }] } },
    { id: 'div_top', type: 'Divider', boundingBox: { x: 24, y: 8, width: 340, height: 1 }, _paintOrder: 2 },
    { id: 'lbl_top', type: 'Text', boundingBox: { x: 25, y: 20, width: 52, height: 14 }, _paintOrder: 3, text: { content: '有效波高', style: { fontSize: 13 } }, fallbackGlyphAssetId: 'g1' },
    { id: 'val_top', type: 'Text', boundingBox: { x: 294, y: 18, width: 45, height: 15 }, _paintOrder: 4, text: { content: '0.2 m', style: { fontSize: 15 } }, fallbackGlyphAssetId: 'g2' },
    { id: 'lbl_l', type: 'Text', boundingBox: { x: 25, y: 60, width: 52, height: 13 }, _paintOrder: 5, text: { content: '风浪高度', style: { fontSize: 13 } }, fallbackGlyphAssetId: 'g3' },
    { id: 'val_l', type: 'Text', boundingBox: { x: 25, y: 84, width: 45, height: 15 }, _paintOrder: 6, text: { content: '0.2 m', style: { fontSize: 15 } }, fallbackGlyphAssetId: 'g4' },
    { id: 'div_mid', type: 'Divider', boundingBox: { x: 194, y: 58, width: 1, height: 44 }, _paintOrder: 7 },
    { id: 'lbl_r', type: 'Text', boundingBox: { x: 239, y: 60, width: 27, height: 13 }, _paintOrder: 8, text: { content: '风速', style: { fontSize: 13 } }, fallbackGlyphAssetId: 'g5' },
    { id: 'val_r', type: 'Text', boundingBox: { x: 239, y: 84, width: 28, height: 15 }, _paintOrder: 9, text: { content: '4.5', style: { fontSize: 15 } }, fallbackGlyphAssetId: 'g6' },
    { id: 'unit_r', type: 'Text', boundingBox: { x: 274, y: 89, width: 22, height: 10 }, _paintOrder: 10, text: { content: 'm/s', style: { fontSize: 11 } }, fallbackGlyphAssetId: 'g7' }
  ];

  const doc = LayoutInfer.buildIR2Document({ viewport: { width: 388, height: 120 }, assets: {}, flatNodes });
  const card = doc.root.id === 'c1' ? doc.root : doc.root.children[0];
  assert.equal(card.children.some(c => c.type === 'Grid'), false, 'Full-width row + 2-col Divider row must not fuse into Grid');
  const rows = card.children.filter(c => c.type === 'Row');
  assert.equal(rows.length, 2, 'Expected 2 independent Rows');
  const secondRow = rows[1];
  const divIdx = secondRow.children.findIndex(c => c.type === 'Divider');
  assert.ok(divIdx > 0, 'Divider must remain a direct child between left and right columns');
  const rightCol = secondRow.children[divIdx + 1];
  assert.equal(rightCol.type, 'Column');
  const unitRow = rightCol.children.find(c => c.type === 'Row');
  assert.ok(unitRow && unitRow.children.some(c => c.id === 'unit_r'), 'Inline unit m/s must stay grouped inside right Column');
});

test('HtmlEmitter does not double-apply CSS transform on Vector/Text nodes with SVG-baked transforms', () => {
  const ir = {
    meta: { version: '2.2', viewport: { width: 120, height: 48 } },
    assets: {
      svg_arrow: {
        kind: 'svg',
        content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 16"><path transform="matrix(0 -1 1 0 0 16)" d="M0 0L8 5L0 10"/></svg>',
        intrinsicSize: { width: 10, height: 16 }
      }
    },
    root: {
      id: 'root_box',
      type: 'Row',
      layout: { boundingBox: { x: 0, y: 0, width: 120, height: 48 }, width: { mode: 'fixed', value: 120 }, height: { mode: 'fixed', value: 48 } },
      children: [
        {
          id: 'arrow_vec',
          type: 'Vector',
          layout: { boundingBox: { x: 10, y: 16, width: 10, height: 16 }, width: { mode: 'fixed', value: 10 }, height: { mode: 'fixed', value: 16 } },
          style: { transform: { matrix: [0, -1, 1, 0, 0, 0] } },
          media: { assetId: 'svg_arrow' }
        }
      ]
    }
  };

  const html = HtmlEmitter.emitHtmlDocument(ir, { scaleMode: 'fixed' });
  const arrowMatch = html.match(/data-ir-id="arrow_vec"[^>]*style="([^"]*)"/);
  assert.ok(arrowMatch, 'arrow_vec element should be rendered');
  assert.ok(!arrowMatch[1].includes('transform:'), `Vector wrapper must not emit CSS transform, got: ${arrowMatch[1]}`);
});

test('LayoutInfer keeps edge-grazing inline label Row and divider-aligned Columns without Stack fallback', () => {
  const flatNodes = [
    { id: 'c1', type: 'Box', boundingBox: { x: 0, y: 0, width: 388, height: 340 }, _paintOrder: 1, style: { border: { all: { width: 2, paint: { type: 'solid', color: { value: '#6C6F7F' } } } } } },
    { id: 'title', type: 'Text', boundingBox: { x: 25, y: 25, width: 92, height: 22 }, _paintOrder: 2, text: { content: '气象信息', style: { fontSize: 23 } } },
    { id: 'close_btn', type: 'Vector', boundingBox: { x: 345, y: 28, width: 14, height: 14 }, _paintOrder: 3 },
    { id: 'div_1', type: 'Divider', boundingBox: { x: 24, y: 70, width: 340, height: 1 }, _paintOrder: 4 },
    // Edge-grazing inline label (21..69) next to wide input box (65..372, 8px wider than divider right 364)
    { id: 'lbl_time', type: 'Text', boundingBox: { x: 21, y: 89, width: 48, height: 21 }, _paintOrder: 5, text: { content: '时间：', style: { fontSize: 16 } } },
    { id: 'box_time', type: 'Box', boundingBox: { x: 65, y: 82, width: 307, height: 40 }, _paintOrder: 6 },
    { id: 'txt_date', type: 'Text', boundingBox: { x: 115, y: 89, width: 158, height: 21 }, _paintOrder: 7, text: { content: '2026-04-26 13:00:00', style: { fontSize: 16 } } },
    { id: 'div_2', type: 'Divider', boundingBox: { x: 24, y: 134, width: 340, height: 1 }, _paintOrder: 8 },
    // Equal-column row inset at x=47 aligned to divider_mid at x=194 (symmetric inside 24..364)
    { id: 'lbl_l', type: 'Text', boundingBox: { x: 47, y: 148, width: 26, height: 13 }, _paintOrder: 9, text: { content: '风向', style: { fontSize: 13 } } },
    { id: 'val_l', type: 'Text', boundingBox: { x: 48, y: 171, width: 61, height: 15 }, _paintOrder: 10, text: { content: '158.1°', style: { fontSize: 15 } } },
    { id: 'div_mid', type: 'Divider', boundingBox: { x: 194, y: 146, width: 1, height: 44 }, _paintOrder: 11 },
    { id: 'lbl_r', type: 'Text', boundingBox: { x: 239, y: 148, width: 27, height: 13 }, _paintOrder: 12, text: { content: '风速', style: { fontSize: 13 } } },
    { id: 'val_r', type: 'Text', boundingBox: { x: 239, y: 171, width: 28, height: 15 }, _paintOrder: 13, text: { content: '4.5', style: { fontSize: 15 } } },
    { id: 'unit_r', type: 'Text', boundingBox: { x: 274, y: 176, width: 22, height: 10 }, _paintOrder: 14, text: { content: 'm/s', style: { fontSize: 11 } } },
    { id: 'div_3', type: 'Divider', boundingBox: { x: 24, y: 202, width: 340, height: 1 }, _paintOrder: 15 }
  ];

  const doc = LayoutInfer.buildIR2Document({ viewport: { width: 388, height: 340 }, assets: {}, flatNodes });
  const card = doc.root.id === 'c1' ? doc.root : doc.root.children[0];
  assert.equal(card.type, 'Column', `Card must stay Column instead of collapsing to ${card.type}`);
  const timeRow = card.children.find(c => c.type === 'Row' && c.children?.some(ch => ch.id === 'lbl_time'));
  assert.ok(timeRow && timeRow.children.some(ch => ch.id === 'box_time'), 'Edge-grazing label and input box must form a Row');
  assert.equal(card.children.some(c => c.layout?.position === 'absolute'), false, 'No flow child should be forced to absolute');
});
