(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const utils = isNode ? require('./utils') : root.IR2.Utils;
  const api = factory(utils);
  if (isNode) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.LayoutNormalizer = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils) {
  const { round } = Utils;

  /**
   * Collect positive spacing values (padding & gap) across the IR tree
   * and infer the dominant design base unit (e.g. 4 or 8 or 2) without magic thresholds.
   */
  function inferDesignBaseUnit(root) {
    const samples = [];
    function collect(node) {
      if (!node || !node.layout) return;
      const p = node.layout.padding;
      if (p) {
        for (const v of [p.top, p.right, p.bottom, p.left]) {
          if (Number.isFinite(v) && v >= 2) samples.push(Math.round(v));
        }
      }
      if (Number.isFinite(node.layout.gap) && node.layout.gap >= 2) {
        samples.push(Math.round(node.layout.gap));
      }
      if (Array.isArray(node.children)) node.children.forEach(collect);
    }
    collect(root);

    if (samples.length === 0) return { baseUnit: 4, confidence: 0 };

    const candidates = [8, 4, 2];
    let bestUnit = 4;
    let bestScore = -1;

    for (const unit of candidates) {
      let hits = 0;
      for (const s of samples) {
        const rem = s % unit;
        if (rem <= 1 || unit - rem <= 1) hits++;
      }
      const ratio = hits / samples.length;
      // Prefer larger unit when coverage is >= 70%
      const score = ratio >= 0.70 ? ratio + unit * 0.01 : ratio;
      if (score > bestScore) {
        bestScore = score;
        bestUnit = unit;
      }
    }

    return {
      baseUnit: bestUnit,
      confidence: round(Math.min(1, bestScore), 2)
    };
  }

  function snapToUnit(val, unit) {
    if (!Number.isFinite(val) || val <= 0) return 0;
    return Math.max(0, Math.round(val / unit) * unit);
  }

  /**
   * Compute half of the vertical overhang (lineHeight - inkHeight) / 2
   * for a Text node (or a Row containing Text nodes).
   */
  function getNodeVerticalOverhang(node) {
    if (!node) return 0;
    if (node.type === 'Text') {
      if (node.layout?.height?.mode === 'fixed') return 0;
      const inkH = node._inkHeight ?? node.layout?.boundingBox?.height ?? 0;
      const lh = node.text?.style?.lineHeight?.value;
      if (Number.isFinite(lh) && lh > inkH) {
        return round((lh - inkH) / 2, 1);
      }
      return 0;
    }
    if (node.type === 'Row' && Array.isArray(node.children) && node.children.length > 0) {
      if (node.layout?.height?.mode === 'fixed') return 0;
      const rowH = node.layout?.boundingBox?.height || 0;
      let maxOv = 0;
      for (const ch of node.children) {
        if (ch.type === 'Text' && ch.layout?.height?.mode !== 'fixed') {
          const lh = ch.text?.style?.lineHeight?.value || 0;
          // Only count overhang if the Text line-box actually extends beyond the Row's own boundingBox
          if (lh > rowH) {
            maxOv = Math.max(maxOv, round((lh - rowH) / 2, 1));
          }
        }
      }
      return maxOv;
    }
    return 0;
  }

  function getEffectiveNodeHeight(node) {
    if (!node || !node.layout) return 0;
    if (node.type === 'Text' && node.text?.style?.lineHeight?.value) {
      const bbH = node.layout.boundingBox?.height || 0;
      return Math.max(bbH, node.text.style.lineHeight.value);
    }
    return node.layout.boundingBox?.height || 0;
  }

  function getEffectiveNodeWidth(node) {
    if (!node || !node.layout) return 0;
    return node.layout.boundingBox?.width || 0;
  }

  /**
   * Normalize padding, gap, and margins with line-box compensation and
   * strict budget conservation so inner content never blows up outer containers.
   */
  function normalizeContainerBudgets(root, options = {}) {
    const { baseUnit } = inferDesignBaseUnit(root);
    const symTol = Math.max(2, baseUnit);
    const snapGrid = options.snapToGrid !== false;
    const diagnostics = [];

    function walk(node) {
      if (!node) return;
      if (Array.isArray(node.children)) {
        node.children.forEach(walk);
      }

      if (!node.layout || !Array.isArray(node.children) || node.children.length === 0) {
        return;
      }

      // Skip Stack/Canvas where children are absolute-positioned or untrusted
      if (node.type === 'Stack' || node.type === 'Canvas') {
        return;
      }

      const flowChildren = node.children.filter(c => c.layout?.position !== 'absolute');
      if (flowChildren.length === 0) return;

      const L = node.layout;
      const pBox = L.boundingBox || { width: 0, height: 0 };
      const bw = node.style?.border?.all?.width || 0;

      // 1. Line-box vs Ink-box compensation on vertical padding & Column gaps
      if (L.padding) {
        const p = { ...L.padding };
        if (node.type === 'Column') {
          const topOv = getNodeVerticalOverhang(flowChildren[0]);
          const botOv = getNodeVerticalOverhang(flowChildren[flowChildren.length - 1]);
          if (topOv > 0 && p.top > 0) p.top = Math.max(0, round(p.top - topOv, 1));
          if (botOv > 0 && p.bottom > 0) p.bottom = Math.max(0, round(p.bottom - botOv, 1));
        } else if (node.type === 'Row' && (L.alignItems === 'center' || !L.alignItems)) {
          // Priority 1: Flex vertical centering (alignItems: 'center') handles vertical positioning
          // without adding top/bottom padding that would double-count with Text lineHeight and blow up rowHeight.
          const innerPillChildren = flowChildren.filter(c =>
            (c.type === 'Box' || c.type === 'Row') &&
            (c.style?.fills?.length || c.style?.border) &&
            (c.layout?.boundingBox?.height || 0) <= pBox.height - 2 &&
            (c.layout?.boundingBox?.height || 0) >= pBox.height * 0.65
          );
          const isSegmentedCapsule = pBox.height > 0 && pBox.height <= 56 && flowChildren.length >= 2 && innerPillChildren.length >= 1;
          if (isSegmentedCapsule) {
            L.height = { mode: 'fixed', value: pBox.height };
            delete L.minHeight;
            for (const pill of innerPillChildren) {
              pill.layout.height = { mode: 'fixed', value: pill.layout.boundingBox.height };
              delete pill.layout.minHeight;
            }
          }
          const hasHeightConstraint = L.minHeight?.mode === 'fixed' || L.height?.mode === 'fixed';
          const isStyledCenterBox = pBox.height > 0 && L.height?.mode !== 'fill' && Boolean(node.style?.fills?.length || node.style?.border) && flowChildren.every(c => (c.layout?.boundingBox?.height || 0) <= pBox.height);
          if (!isSegmentedCapsule && pBox.height > 0 && (hasHeightConstraint || isStyledCenterBox)) {
            if (!hasHeightConstraint) {
              L.minHeight = { mode: 'fixed', value: pBox.height };
            }
            p.top = 0;
            p.bottom = 0;
          } else if (!isSegmentedCapsule) {
            let maxOv = 0;
            for (const ch of flowChildren) {
              maxOv = Math.max(maxOv, getNodeVerticalOverhang(ch));
            }
            if (maxOv > 0) {
              if (p.top > 0) p.top = Math.max(0, round(p.top - maxOv, 1));
              if (p.bottom > 0) p.bottom = Math.max(0, round(p.bottom - maxOv, 1));
            }
          }
          // If both horizontally and vertically centered single-child pill/button, let Flexbox center it cleanly
          if (flowChildren.length === 1 && L.justifyContent === 'center' && L.alignItems === 'center' && (hasHeightConstraint || isStyledCenterBox)) {
            if (pBox.width > 0 && L.width?.mode !== 'fill' && L.minWidth?.mode !== 'fixed') {
              L.minWidth = { mode: 'fixed', value: pBox.width };
            }
            p.left = 0;
            p.right = 0;
          }
        }

        // 2. Symmetry normalization (top==bottom, left==right when within data-driven tolerance)
        if (p.top > 0 && p.bottom > 0 && Math.abs(p.top - p.bottom) <= symTol) {
          const avgY = round((p.top + p.bottom) / 2, 1);
          const snappedY = snapGrid ? snapToUnit(avgY, baseUnit) : avgY;
          p.top = snappedY;
          p.bottom = snappedY;
        }
        if (p.left > 0 && p.right > 0 && Math.abs(p.left - p.right) <= symTol) {
          const avgX = round((p.left + p.right) / 2, 1);
          const snappedX = snapGrid ? snapToUnit(avgX, baseUnit) : avgX;
          p.left = snappedX;
          p.right = snappedX;
        }

        L.padding = p;
      }

      // 3. Column gap compensation for consecutive Text line-box overhangs & micro-margin cleanup
      if (node.type === 'Column' && flowChildren.length >= 2 && Number.isFinite(L.gap) && L.gap > 0) {
        let totalOverhang = 0;
        let pairs = 0;
        const pairOverhangs = [];
        for (let i = 1; i < flowChildren.length; i++) {
          const prevOv = getNodeVerticalOverhang(flowChildren[i - 1]);
          const currOv = getNodeVerticalOverhang(flowChildren[i]);
          const pairOv = round(prevOv + currOv, 1);
          pairOverhangs.push(pairOv);
          if (pairOv > 0) {
            totalOverhang += pairOv;
            pairs++;
          }
        }
        if (pairs > 0 && pairs === flowChildren.length - 1) {
          const avgOverhang = totalOverhang / pairs;
          L.gap = Math.max(0, round(L.gap - avgOverhang, 1));
        } else if (pairs > 0) {
          // Mixed Column (e.g., fixed-height Rows with ov=0 plus loose Text Rows with ov>0):
          // preserve L.gap for ov=0 pairs and absorb pair overhang into child margin.top.
          for (let i = 1; i < flowChildren.length; i++) {
            const pairOv = pairOverhangs[i - 1];
            if (pairOv > 0) {
              const ch = flowChildren[i];
              ch.layout = ch.layout || {};
              ch.layout.margin = ch.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 };
              if ((ch.layout.margin.top || 0) > 0) {
                ch.layout.margin.top = Math.max(0, round(ch.layout.margin.top - pairOv, 1));
              }
            }
          }
        }
        if (snapGrid && L.gap >= baseUnit) {
          const snappedGap = snapToUnit(L.gap, baseUnit);
          if (Math.abs(snappedGap - L.gap) <= symTol) {
            L.gap = snappedGap;
          }
        }
      }

      // Clean up tiny noise left/top margins that break alignment, and align sibling left margins within symTol
      if (node.type === 'Column') {
        for (const ch of flowChildren) {
          if (ch.layout?.margin) {
            if (ch.layout.margin.left > 0 && ch.layout.margin.left <= symTol) {
              ch.layout.margin.left = 0;
            }
            if (ch.layout.margin.right > 0 && ch.layout.margin.right <= symTol) {
              ch.layout.margin.right = 0;
            }
            if (!ch.layout.margin.top && !ch.layout.margin.right && !ch.layout.margin.bottom && !ch.layout.margin.left) {
              delete ch.layout.margin;
            }
          }
        }
        const nonZeroLefts = flowChildren
          .map(ch => ch.layout?.margin?.left || 0)
          .filter(v => v > 0);
        if (nonZeroLefts.length >= 2) {
          const minL = Math.min(...nonZeroLefts);
          const maxL = Math.max(...nonZeroLefts);
          if (maxL - minL <= symTol) {
            const counts = new Map();
            for (const v of nonZeroLefts) counts.set(v, (counts.get(v) || 0) + 1);
            let modeL = nonZeroLefts[0];
            let bestCount = -1;
            for (const [v, c] of counts.entries()) {
              if (c > bestCount) { bestCount = c; modeL = v; }
            }
            for (const ch of flowChildren) {
              if (ch.layout?.margin?.left > 0) {
                ch.layout.margin.left = modeL;
              }
            }
          }
        }
      }

      // 4. Budget Conservation Guard: only trim fixed-height containers so hug-height cards never shift children upward
      if (pBox.height > 0 && node.type === 'Column' && L.height?.mode === 'fixed') {
        const padT = L.padding?.top || 0;
        const padB = L.padding?.bottom || 0;
        let childrenH = 0;
        for (let i = 0; i < flowChildren.length; i++) {
          const ch = flowChildren[i];
          childrenH += getEffectiveNodeHeight(ch);
          childrenH += (ch.layout?.margin?.top || 0) + (ch.layout?.margin?.bottom || 0);
          if (i > 0) childrenH += (L.gap || 0);
        }
        const availH = Math.max(0, pBox.height - bw * 2);
        const usedH = padT + padB + childrenH;
        if (usedH > availH + 1) {
          const overflow = usedH - availH;
          if (L.padding && (padT + padB) > 0) {
            const padSum = padT + padB;
            const trim = Math.min(padSum, overflow);
            const ratio = (padSum - trim) / padSum;
            L.padding.top = round(padT * ratio, 1);
            L.padding.bottom = round(padB * ratio, 1);
            const remainingOverflow = overflow - trim;
            if (remainingOverflow > 0 && L.gap > 0 && flowChildren.length > 1) {
              const gapCount = flowChildren.length - 1;
              L.gap = Math.max(0, round(L.gap - remainingOverflow / gapCount, 1));
            }
          } else if (L.gap > 0 && flowChildren.length > 1) {
            const gapCount = flowChildren.length - 1;
            L.gap = Math.max(0, round(L.gap - overflow / gapCount, 1));
          }
          diagnostics.push({
            nodeId: node.id,
            axis: 'y',
            reason: 'budget_conservation_trimmed',
            overflowPx: round(overflow, 1)
          });
        }
      }

      if (pBox.width > 0 && node.type === 'Row') {
        const padL = L.padding?.left || 0;
        const padR = L.padding?.right || 0;
        let childrenW = 0;
        for (let i = 0; i < flowChildren.length; i++) {
          const ch = flowChildren[i];
          childrenW += getEffectiveNodeWidth(ch);
          childrenW += (ch.layout?.margin?.left || 0) + (ch.layout?.margin?.right || 0);
          if (i > 0 && L.justifyContent !== 'space-between') childrenW += (L.gap || 0);
        }
        const availW = Math.max(0, pBox.width - bw * 2);
        const usedW = padL + padR + childrenW;
        if (usedW > availW + 1) {
          const overflow = usedW - availW;
          if (L.padding && (padL + padR) > 0) {
            const padSum = padL + padR;
            const trim = Math.min(padSum, overflow);
            const ratio = (padSum - trim) / padSum;
            L.padding.left = round(padL * ratio, 1);
            L.padding.right = round(padR * ratio, 1);
          }
          diagnostics.push({
            nodeId: node.id,
            axis: 'x',
            reason: 'budget_conservation_trimmed',
            overflowPx: round(overflow, 1)
          });
        }
      }
    }

    walk(root);
    return { baseUnit, diagnostics };
  }

  function getVisualStyleKey(node) {
    if (!node) return '';
    const st = node.style || {};
    const parts = [];
    if (Array.isArray(st.fills) && st.fills.length > 0) {
      parts.push('f:' + st.fills.map(f => f.type === 'solid' ? (f.color?.value || '') : (f.type + ':' + (f.stops || []).map(s => s.color?.value || '').join(','))).join('+'));
    }
    if (Array.isArray(st.borders) && st.borders.length > 0) {
      parts.push('b:' + st.borders.map(b => `${b.width || 1}:${b.color?.value || ''}`).join('+'));
    }
    if (Array.isArray(st.shadows) && st.shadows.length > 0) {
      parts.push('s:' + st.shadows.map(s => `${s.type || 'outer'}:${s.color?.value || ''}`).join('+'));
    }
    if (node.type === 'Text' && node.text?.style) {
      const ts = node.text.style;
      parts.push(`t:${ts.fontSize || ''}:${ts.fill?.color?.value || ''}`);
    }
    return parts.length > 0 ? `[${parts.join('|')}]` : '';
  }

  function getSubtreeSignature(node) {
    if (!node) return '';
    const vKey = getVisualStyleKey(node);
    if (!Array.isArray(node.children) || node.children.length === 0) {
      return `${node.type}${vKey}`;
    }
    const childSigs = node.children.map(getSubtreeSignature).join(',');
    return `${node.type}${vKey}(${childSigs})`;
  }

  function collectLeafFields(node, prefix = '') {
    const fields = [];
    if (!node) return fields;
    if (node.type === 'Text') {
      const role = node.meta?.dataBinding?.role;
      if (role !== 'static_label') {
        fields.push({
          nodeId: node.id,
          kind: 'string',
          sample: node.text?.content || '',
          key: node.meta?.dataBinding?.propName || `${prefix || 'text'}_${fields.length + 1}`
        });
      }
    } else if (node.type === 'Image' || node.type === 'Vector') {
      fields.push({
        nodeId: node.id,
        kind: 'asset',
        sample: node.media?.assetId || node.id,
        key: `icon_${fields.length + 1}`
      });
    }
    if (Array.isArray(node.children)) {
      node.children.forEach((c, idx) => {
        fields.push(...collectLeafFields(c, `${prefix}${idx}`));
      });
    }
    return fields;
  }

  /**
   * Detect isomorphic sibling subtrees (cards, list items, metric cells) and mark them
   * as Repeater templates so AI can emit clean loops instead of duplicating markup.
   */
  function foldRepeatedSubtrees(root) {
    const repeaters = [];

    function walk(node) {
      if (!node || !Array.isArray(node.children)) return;
      node.children.forEach(walk);

      if ((node.type === 'Column' || node.type === 'Row' || node.type === 'Grid') && node.children.length >= 2) {
        const sigCounts = new Map();
        for (const ch of node.children) {
          if (ch.type === 'Divider' || ch.type === 'Spacer') continue;
          // Require compound subtree (has children) so we don't fold unrelated primitive texts
          if (!Array.isArray(ch.children) || ch.children.length === 0) continue;
          const sig = getSubtreeSignature(ch);
          if (!sigCounts.has(sig)) sigCounts.set(sig, []);
          sigCounts.get(sig).push(ch);
        }

        for (const [sig, group] of sigCounts.entries()) {
          if (group.length >= 2) {
            const templateNode = group[0];
            const itemFields = collectLeafFields(templateNode);
            const propName = `items_${repeaters.length + 1}`;
            const repInfo = {
              containerId: node.id,
              propName,
              itemCount: group.length,
              templateNodeId: templateNode.id,
              signature: sig,
              itemFields: itemFields.map(f => ({ key: f.key, kind: f.kind, sample: f.sample }))
            };
            repeaters.push(repInfo);
            node.meta = node.meta || {};
            node.meta.repeater = repInfo;
            group.forEach((item, idx) => {
              item.meta = item.meta || {};
              item.meta.repeaterTemplateId = templateNode.id;
              item.meta.repeaterIndex = idx;
            });
            break;
          }
        }
      }
    }

    walk(root);
    return repeaters;
  }

  function safeCamel(str) {
    const cleaned = String(str || 'item').replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    return cleaned || 'item';
  }

  /**
   * Infer decoupled component contract (Props, Callbacks, TrustLevels)
   * and apply optional user-defined Pre-Handoff rules.
   */
  function annotateComponentContracts(irDoc, options = {}) {
    const rules = options.rules || {};
    const nodeRules = rules.nodes || {};
    const props = [];
    const callbacks = [];
    const seenProps = new Set();
    const seenCallbacks = new Set();
    const trustCounts = { exact_style: 0, normalized_flow: 0, untrusted_visual: 0 };

    function addProp(name, type, defaultValue, sourceNodeId) {
      const key = safeCamel(name);
      if (seenProps.has(key)) return;
      seenProps.add(key);
      props.push({ name: key, type, defaultValue, sourceNodeId });
    }

    function addCallback(name, params, triggerNodeId, description) {
      const key = safeCamel(name);
      if (seenCallbacks.has(key)) return;
      seenCallbacks.add(key);
      callbacks.push({ name: key, params, triggerNodeId, description });
    }

    function matchesRule(node) {
      return nodeRules[node.id] || (node.name && nodeRules[node.name]) || null;
    }

    function walk(node, parent) {
      if (!node) return;
      node.meta = node.meta || {};

      // Apply user rule overrides if present
      const rule = matchesRule(node);
      if (rule) {
        if (rule.dataRole) {
          node.meta.dataBinding = { ...(node.meta.dataBinding || {}), role: rule.dataRole, ...(rule.propName ? { propName: rule.propName } : {}) };
        }
        if (rule.interactive) {
          node.meta.interactive = { ...(node.meta.interactive || {}), ...rule.interactive };
        }
        if (rule.forceCanvas) {
          node.type = 'Canvas';
          node.meta.trustLevel = 'untrusted_visual';
          node.meta.canvasHint = rule.canvasHint || 'User-marked Canvas / Custom Draw region';
        }
      }

      // Assign Trust Level
      if (node.type === 'Canvas' || node.meta.trustLevel === 'untrusted_visual') {
        node.meta.trustLevel = 'untrusted_visual';
        trustCounts.untrusted_visual++;
      } else if (node.type === 'Text' || node.type === 'Image' || node.type === 'Vector' || node.style?.fills?.length) {
        node.meta.trustLevel = node.meta.trustLevel || 'exact_style';
        trustCounts.exact_style++;
      } else {
        node.meta.trustLevel = node.meta.trustLevel || 'normalized_flow';
        trustCounts.normalized_flow++;
      }

      // Infer interactive affordances & decoupled callbacks
      if (node.type === 'Switch') {
        const stateKey = node.meta.interactive?.stateKey || `${node.id}_checked`;
        addProp(stateKey, 'boolean', Boolean(node.meta.interactive?.defaultChecked), node.id);
        addCallback(`on_${stateKey}_change`, ['checked: boolean'], node.id, `Toggle ${node.name || node.id}`);
      } else if (node.meta.interactive?.kind === 'collapsible_trigger') {
        const stateKey = node.meta.interactive.stateKey || `${node.id}_expanded`;
        addProp(stateKey, 'boolean', true, node.id);
        addCallback(`on_toggle_${stateKey}`, ['expanded: boolean'], node.id, `Toggle section ${node.meta.interactive.targetId || ''}`);
      } else if (node._isEqualColRow && node.children?.length >= 2) {
        addProp(`${node.id}_active_index`, 'number', 0, node.id);
        addCallback(`on_${node.id}_tab_change`, ['index: number'], node.id, 'Segmented / Tab selection');
      } else if (
        (node.type === 'Row' || node.type === 'Box') &&
        node.children?.length >= 1 &&
        node.children.length <= 3 &&
        node.style?.fills?.length &&
        (node.style?.borderRadius?.topLeft || 0) > 0 &&
        /btn|button|action|cta|submit|confirm|cancel|tag|chip/i.test(node.name || node.meta?.groupId || '')
      ) {
        node.meta.interactive = node.meta.interactive || { kind: 'button' };
        addCallback(`on_${node.name || node.id}_click`, [], node.id, `Button click (${node.name || node.id})`);
      }

      // Data binding props (skip repeater non-template duplicates)
      const isRepeatedDuplicate = node.meta.repeaterIndex !== undefined && node.meta.repeaterIndex > 0;
      if (!isRepeatedDuplicate && node.type === 'Text' && node.meta.dataBinding?.role === 'dynamic_value') {
        const propName = node.meta.dataBinding.propName || `${node.id}_value`;
        addProp(propName, 'string', node.text?.content || '', node.id);
      } else if (!isRepeatedDuplicate && node.type === 'Text' && rule?.propName) {
        addProp(rule.propName, 'string', node.text?.content || '', node.id);
      }

      if (node.meta.repeater) {
        addProp(node.meta.repeater.propName, 'Array<object>', [], node.id);
        addCallback(`on_${node.meta.repeater.propName}_item_click`, ['item: object', 'index: number'], node.id, 'Repeater item selection');
      }

      if (Array.isArray(node.children)) {
        node.children.forEach(c => walk(c, node));
      }
    }

    walk(irDoc.root, null);

    return {
      componentName: options.componentName || irDoc.meta?.componentName || 'IR2Component',
      props,
      callbacks,
      trustCounts
    };
  }

  return {
    inferDesignBaseUnit,
    getNodeVerticalOverhang,
    normalizeContainerBudgets,
    foldRepeatedSubtrees,
    annotateComponentContracts
  };
});
