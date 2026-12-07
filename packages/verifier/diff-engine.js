(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const utils = isNode ? require('../ir2-core/utils') : root.IR2.Utils;
  let pngDiff = null;
  if (isNode) {
    try { pngDiff = require('./png-diff'); } catch (_) {}
  }
  const api = factory(utils, pngDiff);
  if (isNode) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.DiffEngine = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils, pngDiff) {
  const { round, colorDistance, boxesOverlap } = Utils;

  function flattenIRNodes(rootNode) {
    const list = [];
    const parentMap = new Map();
    function walk(node, parent) {
      list.push(node);
      parentMap.set(node.id, parent);
      if (node.children) node.children.forEach(c => walk(c, node));
    }
    walk(rootNode, null);
    return { list, parentMap };
  }

  function isVirtualLayoutNode(id) {
    return /^(grid_|row_|row_split_|col_|spacer_|metric_|tab_slot_)/.test(id);
  }

  /** Measure rendered DOM inside browser / Playwright into standard RuntimeSnapshot */
  function measureDomSnapshot(irDoc, mountEl, options = {}) {
    const rootEl = mountEl.querySelector(`[data-ir-id="${irDoc.root.id}"]`) || mountEl.firstElementChild || mountEl;
    const rootRect = rootEl.getBoundingClientRect();
    const nodes = {};

    const els = mountEl.querySelectorAll('[data-ir-id]');
    els.forEach(el => {
      const id = el.dataset.irId;
      const type = el.dataset.irType;
      const rect = el.getBoundingClientRect();
      const cs = window.getComputedStyle(el);
      const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0 && (rect.width > 0 || rect.height > 0);

      const style = {
        fontSize: round(parseFloat(cs.fontSize) || 0, 1) || undefined,
        fontWeight: parseInt(cs.fontWeight, 10) || undefined,
        color: cs.color && cs.color !== 'rgba(0, 0, 0, 0)' ? cs.color : undefined,
        backgroundColor: cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? cs.backgroundColor : undefined,
        borderRadius: parseFloat(cs.borderRadius) || undefined,
        opacity: round(parseFloat(cs.opacity ?? '1'), 3),
        transform: cs.transform && cs.transform !== 'none' ? cs.transform : undefined
      };

      nodes[id] = {
        id,
        type,
        bounds: {
          x: round(rect.left - rootRect.left, 1),
          y: round(rect.top - rootRect.top, 1),
          width: round(rect.width, 1),
          height: round(rect.height, 1)
        },
        visible,
        scrollWidth: round(el.scrollWidth, 1),
        clientWidth: round(el.clientWidth, 1),
        scrollHeight: round(el.scrollHeight, 1),
        clientHeight: round(el.clientHeight, 1),
        text: type === 'Text' ? (el.textContent || '').trim() : undefined,
        style
      };
    });

    return {
      platform: options.platform || 'web',
      viewport: {
        width: round(rootRect.width, 1),
        height: round(rootRect.height, 1)
      },
      scaleFactor: options.scaleFactor || 1,
      stateName: options.stateName || 'default',
      nodes
    };
  }

  /** Mode 1: 1:1 Design-Viewport Fidelity Verification */
  function verifyFidelity(irDoc, snapshot, options = {}) {
    const posTol = options.positionTol ?? 4;
    const sizeTol = options.sizeTol ?? 6;
    const textWidthTol = options.textWidthTol ?? 18;
    const rootOrigin = irDoc.root.layout.boundingBox;

    const { list } = flattenIRNodes(irDoc.root);
    const missingCritical = [];
    const geometryDrifts = [];
    const styleMismatches = [];
    const textMismatches = [];

    let totalChecked = 0;
    let passedGeometry = 0;

    for (const node of list) {
      if (node.type === 'Spacer') continue;
      const snapNode = snapshot.nodes?.[node.id];
      if (!snapNode) {
        if (!isVirtualLayoutNode(node.id)) {
          missingCritical.push(node.id);
        }
        continue;
      }

      totalChecked++;
      const expected = {
        x: round(node.layout.boundingBox.x - rootOrigin.x, 1),
        y: round(node.layout.boundingBox.y - rootOrigin.y, 1),
        width: round(node.layout.boundingBox.width, 1),
        height: round(node.layout.boundingBox.height, 1)
      };
      const actual = snapNode.bounds;
      const dx = round(actual.x - expected.x, 1);
      const dy = round(actual.y - expected.y, 1);
      const dw = round(actual.width - expected.width, 1);
      const dh = round(actual.height - expected.height, 1);

      const wTol = node.type === 'Text' ? textWidthTol : sizeTol;
      const hTol = node.type === 'Text' ? Math.max(sizeTol, 8) : sizeTol;
      const isVirtualFill = isVirtualLayoutNode(node.id) && node.layout.width?.mode === 'fill';
      const wOk = isVirtualFill ? actual.width >= expected.width - wTol : Math.abs(dw) <= wTol;
      const geoOk = Math.abs(dx) <= posTol && Math.abs(dy) <= posTol && wOk && Math.abs(dh) <= hTol;

      if (geoOk) {
        passedGeometry++;
      } else {
        geometryDrifts.push({
          id: node.id,
          type: node.type,
          expected,
          actual,
          delta: { dx, dy, dw, dh }
        });
      }

      // Text check (skip placeholder text mismatch when lossless fallbackGlyphAssetId SVG is rendered)
      if (node.type === 'Text' && !(node.meta?.needsOcr && node.text?.fallbackGlyphAssetId) && node.text?.content && snapNode.text !== undefined) {
        const expText = node.text.content.replace(/\s+/g, ' ').trim();
        const actText = snapNode.text.replace(/\s+/g, ' ').trim();
        if (expText !== actText) {
          textMismatches.push({ id: node.id, expected: expText, actual: actText });
        }
      }

      // Style contract check
      const st = snapNode.style || {};
      if (node.type === 'Text' && node.text?.style) {
        const ts = node.text.style;
        if (ts.fontSize && st.fontSize && Math.abs(st.fontSize - ts.fontSize) > 1.5) {
          styleMismatches.push({ id: node.id, prop: 'fontSize', expected: ts.fontSize, actual: st.fontSize });
        }
        if (ts.fill?.type === 'solid' && st.color && colorDistance(ts.fill.color.value, st.color) > 0.12) {
          styleMismatches.push({ id: node.id, prop: 'color', expected: ts.fill.color.value, actual: st.color });
        }
      }
      if (node.style?.fills?.length === 1 && node.style.fills[0].type === 'solid' && st.backgroundColor) {
        const expBg = node.style.fills[0].color.value;
        if (colorDistance(expBg, st.backgroundColor) > 0.12) {
          styleMismatches.push({ id: node.id, prop: 'backgroundColor', expected: expBg, actual: st.backgroundColor });
        }
      }
    }

    let pixelDiff = null;
    if (pngDiff && options.groundTruthPng && options.actualPng) {
      const regions = list
        .filter(n => (n.type === 'Box' || n.type === 'Grid' || n.type === 'Switch') && n.layout.boundingBox.width >= 30 && n.layout.boundingBox.height >= 20)
        .slice(0, 12)
        .map(n => ({
          id: n.id,
          x: n.layout.boundingBox.x - rootOrigin.x,
          y: n.layout.boundingBox.y - rootOrigin.y,
          width: n.layout.boundingBox.width,
          height: n.layout.boundingBox.height
        }));
      pixelDiff = pngDiff.comparePngBuffers(options.groundTruthPng, options.actualPng, {
        regions,
        dpr: options.dpr || 1
      });
    }

    const geometryScore = totalChecked > 0 ? round((passedGeometry / totalChecked) * 100) : 100;
    const passed = missingCritical.length === 0 && textMismatches.length === 0 && geometryDrifts.length === 0;

    return {
      mode: 'fidelity',
      passed,
      geometryScore,
      totalChecked,
      passedGeometry,
      missingCritical,
      geometryDrifts,
      styleMismatches,
      textMismatches,
      pixelDiff
    };
  }

  /** Mode 2: Multi-Viewport Adaptive Invariants (no naive pixel diff across scales!) */
  function verifyAdaptiveInvariants(irDoc, snapshotsByScale) {
    const entries = Array.isArray(snapshotsByScale)
      ? snapshotsByScale
      : Object.entries(snapshotsByScale).map(([scale, snap]) => ({ scale: Number(scale), snap }));

    const { list } = flattenIRNodes(irDoc.root);
    const scaleReports = [];

    for (const { scale, snap } of entries) {
      const rootNode = snap.nodes?.[irDoc.root.id];
      const rootW = rootNode?.bounds?.width || snap.viewport?.width || 0;

      const overflows = [];
      const siblingOverlaps = [];
      const ratioViolations = [];

      // 1. Overflow check (bounds + scrollWidth)
      for (const n of Object.values(snap.nodes || {})) {
        if (!n.visible) continue;
        if (n.bounds.x + n.bounds.width > rootW + 4 || n.bounds.x < -4) {
          overflows.push({ id: n.id, reason: 'exceeds_root_width', bounds: n.bounds, rootW });
        }
        if (n.clientWidth > 0 && n.scrollWidth > n.clientWidth + 2 && n.type !== 'Text') {
          overflows.push({ id: n.id, reason: 'horizontal_scroll_overflow', scrollWidth: n.scrollWidth, clientWidth: n.clientWidth });
        }
      }

      // 2. Sibling overlap check inside flow containers (Row / Column / Grid)
      for (const container of list) {
        if (!['Row', 'Column', 'Grid'].includes(container.type) || !Array.isArray(container.children)) continue;
        const flowKids = container.children
          .filter(c => c.type !== 'Spacer' && c.layout?.position !== 'absolute')
          .map(c => snap.nodes?.[c.id])
          .filter(sn => sn && sn.visible);

        for (let i = 0; i < flowKids.length; i++) {
          for (let j = i + 1; j < flowKids.length; j++) {
            const a = flowKids[i];
            const b = flowKids[j];
            if (boxesOverlap(a.bounds, b.bounds, -2)) {
              siblingOverlaps.push({ containerId: container.id, a: a.id, b: b.id, aBounds: a.bounds, bBounds: b.bounds });
            }
          }
        }
      }

      // 3. Proportional aspectRatio conservation
      for (const node of list) {
        if (node.layout?.responsive?.policy === 'proportional' && node.layout.responsive.aspectRatio) {
          const sn = snap.nodes?.[node.id];
          if (!sn || !sn.visible || sn.bounds.height <= 0) continue;
          const actualRatio = sn.bounds.width / sn.bounds.height;
          const expectedRatio = node.layout.responsive.aspectRatio;
          if (Math.abs(actualRatio - expectedRatio) / expectedRatio > 0.12) {
            ratioViolations.push({ id: node.id, expectedRatio, actualRatio: round(actualRatio, 3) });
          }
        }
      }

      const passed = overflows.length === 0 && siblingOverlaps.length === 0 && ratioViolations.length === 0;
      scaleReports.push({ scale, passed, overflows, siblingOverlaps, ratioViolations });
    }

    return {
      mode: 'adaptive_invariants',
      passed: scaleReports.every(r => r.passed),
      scales: scaleReports
    };
  }

  /** Mode 3: Text Stress Matrix Verification (empty / long / unbroken) */
  function verifyStressMatrix(irDoc, stressSnapshots) {
    const baseSnap = stressSnapshots.normal || Object.values(stressSnapshots)[0];
    const { list } = flattenIRNodes(irDoc.root);
    const modeReports = [];

    for (const [mode, snap] of Object.entries(stressSnapshots)) {
      if (mode === 'normal' || !snap) continue;
      const issues = [];
      const rootW = snap.nodes?.[irDoc.root.id]?.bounds?.width || snap.viewport?.width || 0;

      for (const node of list) {
        const sn = snap.nodes?.[node.id];
        if (!sn || !sn.visible) continue;

        // Check ellipsis single-line height lock
        if (node.type === 'Text' && node.text?.overflowPolicy?.mode === 'ellipsis' && node.text.overflowPolicy.maxLines === 1) {
          const baseSn = baseSnap?.nodes?.[node.id];
          const maxAllowedH = baseSn ? baseSn.bounds.height * 1.4 + 4 : (node.text.style?.fontSize || 14) * 2;
          if (sn.bounds.height > maxAllowedH) {
            issues.push({ id: node.id, kind: 'ellipsis_height_blew_up', actualHeight: sn.bounds.height, maxAllowedH });
          }
          if (sn.bounds.x + sn.bounds.width > rootW + 4) {
            issues.push({ id: node.id, kind: 'ellipsis_pushed_past_root', bounds: sn.bounds, rootW });
          }
        }
      }

      // Check flow siblings did not collide after wrapping expansion
      for (const container of list) {
        if (!['Row', 'Column', 'Grid'].includes(container.type) || !Array.isArray(container.children)) continue;
        const cSnap = snap.nodes?.[container.id];
        const flowKids = container.children
          .filter(c => c.type !== 'Spacer' && c.layout?.position !== 'absolute')
          .map(c => snap.nodes?.[c.id])
          .filter(sn => sn && sn.visible);

        for (let i = 0; i < flowKids.length; i++) {
          if (cSnap) {
            const k = flowKids[i];
            if (k.bounds.y + k.bounds.height > cSnap.bounds.y + cSnap.bounds.height + 6) {
              issues.push({ containerId: container.id, id: k.id, kind: 'child_overflows_parent_bottom' });
            }
          }
          for (let j = i + 1; j < flowKids.length; j++) {
            if (boxesOverlap(flowKids[i].bounds, flowKids[j].bounds, -2)) {
              issues.push({ containerId: container.id, a: flowKids[i].id, b: flowKids[j].id, kind: 'stress_sibling_overlap' });
            }
          }
        }
      }

      modeReports.push({ mode, passed: issues.length === 0, issues });
    }

    return {
      mode: 'stress_matrix',
      passed: modeReports.every(r => r.passed),
      cases: modeReports
    };
  }

  /** Mode 4: Interactive State Transitions Verification (Switch / Collapsible) */
  function verifyStateTransitions(irDoc, baselineSnap, stateSnapshots) {
    const states = Array.isArray(irDoc.states) ? irDoc.states : [];
    const results = [];

    for (const st of states) {
      const afterSnap = stateSnapshots?.[st.id];
      if (!afterSnap) {
        results.push({ stateId: st.id, kind: st.kind, passed: false, reason: 'missing_state_snapshot' });
        continue;
      }

      const issues = [];
      const baseRoot = baselineSnap.nodes?.[irDoc.root.id]?.bounds;
      const afterRoot = afterSnap.nodes?.[irDoc.root.id]?.bounds;

      if (st.kind === 'collapsible' && st.targetNodeId) {
        const targetAfter = afterSnap.nodes?.[st.targetNodeId];
        if (targetAfter && targetAfter.visible && targetAfter.bounds.height > 2) {
          issues.push({ kind: 'collapsible_body_still_visible', targetId: st.targetNodeId, height: targetAfter.bounds.height });
        }
        if (baseRoot && afterRoot && afterRoot.height >= baseRoot.height - 4) {
          issues.push({ kind: 'root_height_did_not_collapse', before: baseRoot.height, after: afterRoot.height });
        }
      } else if (st.kind === 'switch') {
        const changed = (st.patches || []).some(p => {
          const b = baselineSnap.nodes?.[p.targetId];
          const a = afterSnap.nodes?.[p.targetId];
          if (!b || !a) return false;
          return JSON.stringify(b.style) !== JSON.stringify(a.style) || JSON.stringify(b.bounds) !== JSON.stringify(a.bounds);
        });
        if (!changed) {
          issues.push({ kind: 'switch_visual_unchanged', stateId: st.id });
        }
      }

      results.push({ stateId: st.id, kind: st.kind, passed: issues.length === 0, issues });
    }

    return {
      mode: 'state_transitions',
      passed: results.every(r => r.passed),
      states: results
    };
  }

  return {
    measureDomSnapshot,
    verifyFidelity,
    verifyAdaptiveInvariants,
    verifyStressMatrix,
    verifyStateTransitions,
    flattenIRNodes
  };
});
