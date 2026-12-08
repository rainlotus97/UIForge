const test = require('node:test');
const assert = require('node:assert/strict');

const HtmlEmitter = require('../packages/emitters/html-emitter');
const ArkUiEmitter = require('../packages/emitters/arkui-emitter');
const SwiftUiEmitter = require('../packages/emitters/swiftui-emitter');
const ComposeEmitter = require('../packages/emitters/compose-emitter');
const HandoffEmitter = require('../packages/emitters/handoff-emitter');
const ArkUiAdapter = require('../packages/verifier/arkui-probe/arkui-adapter');
const DiffEngine = require('../packages/verifier/diff-engine');
const SnapshotSchema = require('../packages/verifier/snapshot-schema');

const SAMPLE_IR = {
  schemaVersion: '2.2.0',
  meta: { viewport: { width: 375, height: 220 }, baseUnit: 'px' },
  tokens: { colors: [], typography: [], radii: [], shadows: [] },
  assets: {},
  root: {
    id: 'card_root',
    type: 'Column',
    layout: {
      boundingBox: { x: 0, y: 0, width: 375, height: 220 },
      width: { mode: 'fixed', value: 375 },
      height: { mode: 'hug' },
      padding: { top: 16, right: 16, bottom: 16, left: 16 },
      gap: 12,
      responsive: { policy: 'fluid' }
    },
    style: {
      fills: [{ type: 'solid', color: { value: '#111827' } }],
      border: {
        align: 'inside',
        all: {
          width: 1.5,
          style: 'solid',
          paint: {
            type: 'linearGradient',
            angle: 135,
            stops: [
              { color: { value: '#38BDF8' }, position: 0 },
              { color: { value: '#818CF8' }, position: 1 }
            ]
          }
        }
      },
      borderRadius: { topLeft: 16, topRight: 16, bottomRight: 16, bottomLeft: 16 }
    },
    meta: { renderMode: 'native' },
    children: [
      {
        id: 'hdr_row',
        type: 'Row',
        layout: {
          boundingBox: { x: 16, y: 16, width: 343, height: 24 },
          width: { mode: 'fill' },
          height: { mode: 'hug' },
          justifyContent: 'space-between',
          alignItems: 'center',
          responsive: { policy: 'fluid' }
        },
        meta: { renderMode: 'native' },
        children: [
          {
            id: 'title_txt',
            type: 'Text',
            layout: {
              boundingBox: { x: 16, y: 18, width: 120, height: 20 },
              width: { mode: 'fill', weight: 1 },
              height: { mode: 'hug' },
              minWidth: { mode: 'fixed', value: 0 },
              responsive: { policy: 'fluid' }
            },
            text: {
              content: '自动碰撞预警',
              overflowPolicy: { mode: 'ellipsis', maxLines: 1 },
              style: { fontSize: 16, fontWeight: 600, fill: { type: 'solid', color: { value: '#FFFFFF' } } }
            },
            meta: { renderMode: 'native' }
          },
          {
            id: 'switch_alerts',
            type: 'Switch',
            layout: {
              boundingBox: { x: 315, y: 16, width: 44, height: 24 },
              width: { mode: 'fixed', value: 44 },
              height: { mode: 'fixed', value: 24 },
              responsive: { policy: 'fixed' }
            },
            style: {
              fills: [{ type: 'solid', color: { value: '#10B981' } }],
              borderRadius: { topLeft: 12, topRight: 12, bottomRight: 12, bottomLeft: 12 }
            },
            meta: { renderMode: 'native', interactive: { kind: 'switch', stateKey: 'switch_alerts', defaultChecked: true } },
            children: [
              {
                id: 'switch_thumb',
                type: 'Box',
                layout: { boundingBox: { x: 338, y: 19, width: 18, height: 18 }, width: { mode: 'fixed', value: 18 }, height: { mode: 'fixed', value: 18 }, responsive: { policy: 'proportional', aspectRatio: 1 } },
                style: { fills: [{ type: 'solid', color: { value: '#FFFFFF' } }], borderRadius: { topLeft: 9999, topRight: 9999, bottomRight: 9999, bottomLeft: 9999 } },
                meta: { renderMode: 'native' }
              }
            ]
          }
        ]
      },
      {
        id: 'banner_box',
        type: 'Box',
        layout: {
          boundingBox: { x: 16, y: 52, width: 343, height: 152 },
          width: { mode: 'fill' },
          height: { mode: 'fixed', value: 152 },
          responsive: { policy: 'proportional', aspectRatio: 2.257 }
        },
        style: { fills: [{ type: 'solid', color: { value: '#1E293B' } }], borderRadius: { topLeft: 10, topRight: 10, bottomRight: 10, bottomLeft: 10 } },
        meta: { renderMode: 'native' }
      }
    ]
  },
  states: [
    {
      id: 'switch_alerts_toggled',
      kind: 'switch',
      triggerNodeId: 'switch_alerts',
      stateKey: 'switch_alerts',
      patches: [
        { targetId: 'switch_alerts', style: { fills: [{ type: 'solid', color: { value: '#374151' } }] } }
      ]
    }
  ],
  transitions: [
    { stateId: 'switch_alerts_toggled', trigger: 'click', property: 'backgroundColor', durationMs: 200, easing: 'ease-in-out' }
  ]
};

test('HtmlEmitter outputs gradient border, flex fill/weight, data-ir-id and interactive script', () => {
  const html = HtmlEmitter.emitHtmlDocument(SAMPLE_IR);
  assert.match(html, /ir2-grad-border/);
  assert.match(html, /data-ir-id="card_root"/);
  assert.match(html, /flex:1 1 0%/);
  assert.match(html, /__IR2_SET_STATE__/);
});

test('HtmlEmitter wraps solid layers in linear-gradient for multi-layer fills', () => {
  const multiFillIr = {
    schemaVersion: '2.2.0',
    meta: { viewport: { width: 200, height: 80 }, baseUnit: 'px' },
    assets: {},
    root: {
      id: 'multi_box',
      type: 'Box',
      layout: { boundingBox: { x: 0, y: 0, width: 200, height: 80 }, width: { mode: 'fixed', value: 200 }, height: { mode: 'fixed', value: 80 } },
      style: {
        fills: [
          { type: 'solid', color: { value: '#1E2538' } },
          {
            type: 'linearGradient',
            angle: 180,
            stops: [
              { color: { value: 'rgba(56, 189, 248, 0.25)' }, position: 0 },
              { color: { value: 'rgba(56, 189, 248, 0)' }, position: 1 }
            ]
          }
        ]
      },
      meta: { renderMode: 'native' }
    }
  };

  const html = HtmlEmitter.emitHtmlDocument(multiFillIr);
  assert.match(html, /background:linear-gradient\(180deg[^"]+\),\s*linear-gradient\(#1E2538,\s*#1E2538\)/);
});

test('HtmlEmitter renders lossless fallbackGlyphAssetId SVG and VlmBridge transitions it to native text on patch', () => {
  const VlmBridge = require('../packages/ir2-core/vlm-bridge');
  const glyphIr = {
    schemaVersion: '2.2.0',
    meta: { viewport: { width: 200, height: 60 }, baseUnit: 'px' },
    assets: {
      svg_glyph1: { id: 'svg_glyph1', kind: 'svg', content: '<svg overflow="visible"><path d="M0 0"/></svg>', intrinsicSize: { width: 50, height: 14 } }
    },
    root: {
      id: 't_glyph',
      type: 'Text',
      layout: { boundingBox: { x: 0, y: 0, width: 50, height: 14 }, width: { mode: 'fixed', value: 50 }, height: { mode: 'fixed', value: 14 } },
      text: { content: '[待回填文本 T1]', fallbackGlyphAssetId: 'svg_glyph1', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFF' } } } },
      meta: { renderMode: 'native', needsOcr: true }
    }
  };
  const htmlGlyph = HtmlEmitter.emitHtmlDocument(glyphIr);
  assert.match(htmlGlyph, /<svg overflow="visible"><path d="M0 0"\/><\/svg>/);
  assert.doesNotMatch(htmlGlyph, /\[待回填文本 T1\]/);

  const { doc: hydrated } = VlmBridge.applyVlmPatch(glyphIr, { t_glyph: '招商001' });
  const htmlNative = HtmlEmitter.emitHtmlDocument(hydrated);
  assert.match(htmlNative, />招商001</);
  assert.equal(hydrated.root.layout.width.mode, 'hug');
});

test('ArkUiEmitter emits .id() anchors, .borderRadius(), Toggle, and animateTo', () => {
  const ark = ArkUiEmitter.emitArkUI(SAMPLE_IR);
  assert.match(ark, /\.id\('ir_card_root'\)/);
  assert.match(ark, /Toggle\(\{ type: ToggleType\.Switch/);
  assert.match(ark, /animateTo\(\{ duration: 200/);
  assert.match(ark, /\.aspectRatio\(2\.257\)/);
});

test('ArkUiAdapter normalizes HarmonyOS probe bundle and passes DiffEngine fidelity check', () => {
  const rawBundle = {
    platform: 'harmonyos',
    stateName: 'default',
    viewport: { width: 375, height: 220 },
    nodes: [
      { irId: 'card_root', bounds: { x: 0, y: 0, width: 375, height: 220 }, inspectorAttrs: { BackgroundColor: '#FF111827', BorderRadius: '16.0vp' } },
      { irId: 'hdr_row', bounds: { x: 16, y: 16, width: 343, height: 24 }, inspectorAttrs: {} },
      { irId: 'title_txt', bounds: { x: 16, y: 18, width: 120, height: 20 }, inspectorAttrs: { Content: '自动碰撞预警', FontSize: '16.0fp', FontColor: '#FFFFFFFF', FontWeight: 'FontWeight.SemiBold' } },
      { irId: 'switch_alerts', bounds: { x: 315, y: 16, width: 44, height: 24 }, inspectorAttrs: { BackgroundColor: '#FF10B981' } },
      { irId: 'switch_thumb', bounds: { x: 338, y: 19, width: 18, height: 18 }, inspectorAttrs: { BackgroundColor: '#FFFFFFFF' } },
      { irId: 'banner_box', bounds: { x: 16, y: 52, width: 343, height: 152 }, inspectorAttrs: { BackgroundColor: '#FF1E293B' } }
    ]
  };

  const snap = ArkUiAdapter.normalizeArkUiCapture(rawBundle);
  const schemaVal = SnapshotSchema.validateRuntimeSnapshot(snap);
  assert.equal(schemaVal.valid, true);
  assert.equal(snap.nodes.title_txt.style.fontSize, 16);
  assert.equal(snap.nodes.title_txt.style.fontWeight, 600);

  const fidelity = DiffEngine.verifyFidelity(SAMPLE_IR, snap);
  assert.equal(fidelity.passed, true);
  assert.equal(fidelity.geometryScore, 100);

  // Adaptive invariant test (0.85x & 1.25x proportional check)
  const snap85 = JSON.parse(JSON.stringify(snap));
  snap85.viewport.width = 319;
  snap85.nodes.card_root.bounds.width = 319;
  snap85.nodes.hdr_row.bounds.width = 287;
  snap85.nodes.switch_alerts.bounds.x = 259;
  snap85.nodes.switch_thumb.bounds.x = 282;
  snap85.nodes.banner_box.bounds.width = 287;
  snap85.nodes.banner_box.bounds.height = 127.2;

  const adaptive = DiffEngine.verifyAdaptiveInvariants(SAMPLE_IR, { '0.85': snap85, '1.0': snap });
  assert.equal(adaptive.passed, true);

  // State transition check
  const toggledSnap = JSON.parse(JSON.stringify(snap));
  toggledSnap.nodes.switch_alerts.style.backgroundColor = '#374151';
  const stRes = DiffEngine.verifyStateTransitions(SAMPLE_IR, snap, { switch_alerts_toggled: toggledSnap });
  assert.equal(stRes.passed, true);
});

test('HtmlEmitter and ArkUiEmitter emit Scroll, layered Column+Stack overlays, and Grid colSpan cleanly', () => {
  const hybridDoc = {
    schemaVersion: '2.2.0',
    meta: { viewport: { width: 360, height: 240 }, baseUnit: 'px' },
    tokens: { colors: [], typography: [], radii: [], shadows: [] },
    assets: {},
    root: {
      id: 'hybrid_root',
      type: 'Column',
      layout: {
        boundingBox: { x: 0, y: 0, width: 360, height: 240 },
        width: { mode: 'fixed', value: 360 },
        height: { mode: 'fixed', value: 240 },
        padding: { top: 12, right: 12, bottom: 12, left: 12 },
        gap: 10,
        position: 'relative',
        clipsContent: true
      },
      meta: { renderMode: 'native' },
      children: [
        {
          id: 'bg_glow',
          type: 'Box',
          layout: {
            boundingBox: { x: -20, y: -20, width: 80, height: 80 },
            width: { mode: 'fixed', value: 80 },
            height: { mode: 'fixed', value: 80 },
            position: 'absolute',
            inset: { top: -20, left: -20 },
            zIndex: 0
          },
          style: { fills: [{ type: 'solid', color: { value: '#263FEC' } }] },
          meta: { renderMode: 'native', isDecoration: true }
        },
        {
          id: 'scroller',
          type: 'Scroll',
          layout: {
            boundingBox: { x: 12, y: 12, width: 336, height: 120 },
            width: { mode: 'fill' },
            height: { mode: 'fixed', value: 120 },
            scrollDirection: 'vertical',
            clipsContent: true,
            gap: 8,
            zIndex: 1
          },
          meta: { renderMode: 'native' },
          children: [
            {
              id: 'scroll_item_txt',
              type: 'Text',
              layout: { boundingBox: { x: 12, y: 12, width: 100, height: 20 }, width: { mode: 'hug' }, height: { mode: 'hug' } },
              text: { content: '滚动正文', style: { fontSize: 14, fill: { type: 'solid', color: { value: '#FFFFFF' } } } },
              meta: { renderMode: 'native' }
            }
          ]
        },
        {
          id: 'badge_top_right',
          type: 'Box',
          layout: {
            boundingBox: { x: 300, y: 8, width: 48, height: 20 },
            width: { mode: 'fixed', value: 48 },
            height: { mode: 'fixed', value: 20 },
            position: 'absolute',
            inset: { top: 8, right: 12 },
            zIndex: 10
          },
          style: { fills: [{ type: 'solid', color: { value: '#10B981' } }] },
          meta: { renderMode: 'native' }
        }
      ]
    }
  };

  const html = HtmlEmitter.emitHtmlDocument(hybridDoc);
  assert.match(html, /ir2-scroll/);
  assert.match(html, /overflow-y:auto/);
  assert.match(html, />滚动正文</);
  assert.doesNotMatch(html, /待回填/);

  const ark = ArkUiEmitter.emitArkUI(hybridDoc);
  assert.match(ark, /Stack\(\{ alignContent: Alignment\.TopStart \}\)/);
  assert.match(ark, /Scroll\(\)/);
  assert.match(ark, /\.scrollable\(ScrollDirection\.Vertical\)/);
  assert.match(ark, /\.markAnchor\(\{ x: 60, y: 0 \}\)/);
  assert.match(ark, /Text\("滚动正文"\)/);
});

test('HtmlEmitter and ArkUiEmitter support bounded proportional design-scale mode', () => {
  const htmlProp = HtmlEmitter.emitHtmlDocument(SAMPLE_IR, {
    scaleMode: 'proportional',
    viewportWidth: 300
  });
  assert.match(htmlProp, /class="ir2-scale-frame"/);
  assert.match(htmlProp, /data-scale-mode="proportional"/);
  assert.match(htmlProp, /data-design-scale="0\.8"/);
  assert.match(htmlProp, /style="width:300px;height:176px"/);
  assert.match(htmlProp, /transform:scale\(0\.8\)/);

  const htmlClamped = HtmlEmitter.emitHtmlDocument(SAMPLE_IR, {
    scaleMode: 'proportional',
    viewportWidth: 1200
  });
  assert.match(htmlClamped, /data-design-scale="2"/);
  assert.match(htmlClamped, /transform:scale\(2\)/);

  const arkProp = ArkUiEmitter.emitArkUI(SAMPLE_IR, {
    scaleMode: 'proportional',
    viewportWidth: 300
  });
  assert.match(arkProp, /private get designScale\(\): number/);
  assert.match(arkProp, /\.scale\(\{ x: this\.designScale, y: this\.designScale, centerX: 0, centerY: 0 \}\)/);

  // Image fill opacity < 1 & proportional ellipsis suppression
  const imgOpacityDoc = {
    schemaVersion: '2.2.0',
    meta: { viewport: { width: 200, height: 80 }, baseUnit: 'px' },
    assets: { img_bg: { id: 'img_bg', kind: 'png', content: 'data:image/png;base64,AAAA' } },
    root: {
      id: 'r',
      type: 'Row',
      layout: { boundingBox: { x: 0, y: 0, width: 200, height: 80 }, width: { mode: 'fixed', value: 200 }, height: { mode: 'fixed', value: 80 } },
      style: { fills: [{ type: 'image', assetId: 'img_bg', opacity: 0.22 }] },
      meta: { renderMode: 'native' },
      children: [
        {
          id: 't1',
          type: 'Text',
          layout: { boundingBox: { x: 10, y: 10, width: 60, height: 20 }, width: { mode: 'hug' }, height: { mode: 'hug' } },
          text: { content: '管理员', overflowPolicy: { mode: 'ellipsis', maxLines: 1 }, style: { fontSize: 16, fill: { type: 'solid', color: { value: '#111' } } } },
          meta: { renderMode: 'native' }
        }
      ]
    }
  };
  const htmlPropImg = HtmlEmitter.emitHtmlDocument(imgOpacityDoc, { scaleMode: 'proportional' });
  assert.match(htmlPropImg, /opacity%3D%220\.22%22/);
  assert.doesNotMatch(htmlPropImg, /text-overflow:ellipsis/);
  assert.match(htmlPropImg, /white-space:nowrap/);
});

test('SwiftUiEmitter, ComposeEmitter, and HandoffEmitter emit cross-platform code and annotated Agent handoff spec', () => {
  const swift = SwiftUiEmitter.emitSwiftUI(SAMPLE_IR, { scaleMode: 'proportional' });
  assert.match(swift, /struct IR2GeneratedView: View/);
  assert.match(swift, /GeometryReader \{ proxy in/);
  assert.match(swift, /\.scaleEffect\(scale, anchor: \.topLeading\)/);
  assert.match(swift, /Toggle\("", isOn: \$state_switch_alerts_toggled\)/);

  const compose = ComposeEmitter.emitCompose(SAMPLE_IR, { scaleMode: 'proportional' });
  assert.match(compose, /@Composable\s+fun IR2GeneratedView\(\)/);
  assert.match(compose, /BoxWithConstraints \{/);
  assert.match(compose, /graphicsLayer\(scaleX = scale, scaleY = scale/);
  assert.match(compose, /TextOverflow\.Ellipsis/);

  const handoff = HandoffEmitter.emitAgentHandoff(SAMPLE_IR, {
    scaleMode: 'proportional',
    textPolicy: 'nowrap'
  });
  assert.match(handoff, /# Agent UI 复刻交付规范/);
  assert.match(handoff, /annotated-for-ocr\.png/);
  assert.match(handoff, /`proportional`/);
  assert.match(handoff, /`nowrap`/);
  assert.match(handoff, /自动碰撞预警/);
  assert.match(handoff, /\[原生精确\]/);
  assert.match(handoff, /原生精确 \| 自动碰撞预警/);

  // ZipBuilder produces valid PKZIP archive containing all entries
  const ZipBuilder = require('../packages/emitters/zip-builder');
  const zip = ZipBuilder.buildZip([
    { name: 'AGENT_HANDOFF.md', data: handoff },
    { name: 'ground-truth.png', data: new Uint8Array([137, 80, 78, 71]) }
  ]);
  assert.equal(zip[0], 0x50); // 'P'
  assert.equal(zip[1], 0x4b); // 'K'
  const zipStr = Buffer.from(zip).toString('utf8');
  assert.ok(zipStr.includes('AGENT_HANDOFF.md'));
  assert.ok(zipStr.includes('ground-truth.png'));
});
