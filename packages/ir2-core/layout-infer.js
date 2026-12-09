(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const utils = isNode ? require('./utils') : root.IR2.Utils;
  const normalizer = isNode ? require('./layout-normalizer') : root.IR2.LayoutNormalizer;
  const api = factory(utils, normalizer);
  if (isNode) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.LayoutInfer = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils, LayoutNormalizer) {
  const { round, boxesMatch, boxesOverlap, boxContains, unionBox, deepClone } = Utils;

  let virtualCounter = 1;

  function inferResponsivePolicy(node) {
    const bb = node.layout.boundingBox;
    if (node.type === 'Vector' || node.type === 'Divider' || node.type === 'Switch') {
      return { policy: 'fixed' };
    }
    if (node.type === 'Image' || node.aspectRatio || (node.style?.borderRadius?.topLeft >= 9999)) {
      return {
        policy: 'proportional',
        aspectRatio: node.aspectRatio || (bb.height > 0 ? round(bb.width / bb.height, 3) : 1)
      };
    }
    if (node.type === 'Box' && bb.width <= 120 && bb.height <= 44) {
      return { policy: 'fixed' };
    }
    return { policy: 'fluid' };
  }

  function toInitialIRNode(item) {
    const bb = item.boundingBox;
    const node = {
      id: item.id,
      ...(item.name ? { name: item.name } : {}),
      type: item.type,
      layout: {
        boundingBox: { ...bb },
        width: { mode: 'fixed', value: bb.width },
        height: { mode: 'fixed', value: bb.height },
        ...(item.aspectRatio ? { aspectRatio: item.aspectRatio } : {}),
        ...(item.clipsContent ? { clipsContent: true } : {})
      },
      ...(item.style ? { style: deepClone(item.style) } : {}),
      ...(item.text ? { text: deepClone(item.text) } : {}),
      ...(item.media ? { media: deepClone(item.media) } : {}),
      ...(item.assetId ? { assetId: item.assetId } : {}),
      ...(item.chartMeta ? { chartMeta: deepClone(item.chartMeta) } : {}),
      ...(item._clipBox ? { _clipBox: item._clipBox } : {}),
      ...(item._paintOrder !== undefined ? { _paintOrder: item._paintOrder } : {}),
      ...(item._isClosedFillShape ? { _isClosedFillShape: true } : {}),
      meta: {
        renderMode: item.type === 'Vector' ? 'svg_inline' : (item.type === 'Canvas' ? 'rasterize_full' : 'native'),
        ...(item.needsOcr ? { needsOcr: true } : {}),
        ...(item.isDecoration ? { isDecoration: true } : {}),
        ...(item.isBackdrop ? { isBackdrop: true } : {}),
        ...(item.trustLevel ? { trustLevel: item.trustLevel } : {}),
        ...(item.canvasHint ? { canvasHint: item.canvasHint } : {}),
        ...(item._groupId ? { groupId: item._groupId } : {}),
        sourceRef: { rawIds: item._rawIds || [item.id] },
        ...(item.unparsedEffects && item.unparsedEffects.length > 0 ? { unparsedEffects: item.unparsedEffects } : {})
      }
    };

    if (item.type === 'Box') node.children = [];
    if (item.type === 'Text') {
      node._inkHeight = bb.height;
      if (item.needsOcr && item.text?.fallbackGlyphAssetId) {
        node.layout.width = { mode: 'fixed', value: bb.width };
        node.layout.height = { mode: 'fixed', value: bb.height };
        node.layout.flexShrink = 1;
        node.layout.minWidth = { mode: 'fixed', value: 0 };
      } else {
        node.layout.width = { mode: 'hug' };
        node.layout.height = { mode: 'hug' };
        node.layout.flexShrink = 1;
        node.layout.minWidth = { mode: 'fixed', value: 0 };
        if (node.text && node.text.style && !node.text.style.lineHeight) {
          const fs = node.text.style.fontSize || 14;
          if (bb.height > 0 && bb.height <= fs * 1.8) {
            node.text.style.lineHeight = { value: round(Math.max(fs * 1.25, bb.height), 1), unit: 'px' };
          }
        }
      }
    }
    if (item.aspectRatio) {
      node.aspectRatio = item.aspectRatio;
    }
    node.layout.responsive = inferResponsivePolicy(node);
    if (node.layout.responsive.policy === 'fixed' || node.layout.responsive.policy === 'proportional') {
      node.layout.flexShrink = 0;
    }
    return node;
  }

  /** Stage 2: Build containment tree by area and geometric containment */
  function buildContainmentTree(viewport, flatIRNodes, rootBackground = null) {
    // Topology-based Box promotion: any closed filled shape that geometrically contains >= 1 non-decoration child is a Box container
    for (const cand of flatIRNodes) {
      if (cand.type === 'Vector' && cand._isClosedFillShape && cand.style?.fills?.length) {
        const cb = cand.layout.boundingBox;
        const hasContainedChild = flatIRNodes.some(other =>
          other !== cand &&
          !other.meta?.isDecoration &&
          boxContains(cb, other.layout.boundingBox, 2) &&
          (other.layout.boundingBox.width * other.layout.boundingBox.height) < (cb.width * cb.height * 0.96)
        );
        if (hasContainedChild) {
          cand.type = 'Box';
          cand.children = [];
          delete cand.media;
          cand.meta.renderMode = 'native';
        }
      }
      delete cand._isClosedFillShape;
    }

    const root = {
      id: 'root_canvas',
      name: '画板根节点',
      type: 'Box',
      layout: {
        boundingBox: { ...viewport },
        width: { mode: 'fixed', value: viewport.width },
        height: { mode: 'hug' },
        minHeight: { mode: 'fixed', value: viewport.height },
        responsive: { policy: 'fluid' }
      },
      ...(rootBackground ? { style: { fills: rootBackground } } : {}),
      meta: { renderMode: 'native', sourceRef: { rawIds: ['root'] } },
      children: []
    };

    const containers = [...flatIRNodes.filter(n => n.type === 'Box'), root]
      .sort((a, b) => {
        const areaDiff = (b.layout.boundingBox.width * b.layout.boundingBox.height) -
          (a.layout.boundingBox.width * a.layout.boundingBox.height);
        if (areaDiff !== 0) return areaDiff;
        if (a === root) return 1;
        if (b === root) return -1;
        return 0;
      });

    for (const node of flatIRNodes) {
      let bestParent = root;
      let bestArea = Infinity;
      const area = node.layout.boundingBox.width * node.layout.boundingBox.height;

      // 1) If node belongs to a <clipPath> group and overflows its clip container (e.g. blurred ambient glow),
      //    bind directly to the Box whose boundingBox matches _clipBox.
      let pinnedClipHost = false;
      if (node._clipBox && node.meta?.isDecoration) {
        const clipHost = containers.find(
          cand => cand !== node && cand !== root && boxesMatch(cand.layout.boundingBox, node._clipBox, 6)
        );
        if (clipHost && !boxContains(clipHost.layout.boundingBox, node.layout.boundingBox, 3)) {
          bestParent = clipHost;
          pinnedClipHost = true;
        }
      }

      if (!pinnedClipHost) {
        for (const cand of containers) {
          if (cand === node) continue;
          const cb = cand.layout.boundingBox;
          const nb = node.layout.boundingBox;
          const candArea = cb.width * cb.height;
          if (candArea > area && candArea < bestArea) {
            const strictContained = boxContains(cb, nb, 3);
            const isSmallEdgeAttachment =
              cand !== root &&
              area <= candArea * 0.22 &&
              nb.x >= cb.x - 10 &&
              nb.x + nb.width <= cb.x + cb.width + 10 &&
              nb.y >= cb.y - 10 &&
              nb.y + nb.height <= cb.y + cb.height + 10 &&
              boxesOverlap(cb, nb, -1) &&
              (nb.x + nb.width / 2 >= cb.x - 2 && nb.x + nb.width / 2 <= cb.x + cb.width + 2) &&
              (nb.y + nb.height / 2 >= cb.y - 2 && nb.y + nb.height / 2 <= cb.y + cb.height + 2);
            if (strictContained || isSmallEdgeAttachment) {
              bestParent = cand;
              bestArea = candArea;
            }
          } else if (
            node.meta?.isDecoration &&
            node.type !== 'Box' &&
            cand !== root &&
            candArea >= area * 0.92 &&
            candArea < bestArea &&
            (boxesMatch(cand.layout.boundingBox, node.layout.boundingBox, 10) || boxContains(cand.layout.boundingBox, node.layout.boundingBox, 10))
          ) {
            bestParent = cand;
            bestArea = candArea;
          }
        }
        // Fallback for clipped scrollable items overflowing bottom/right of their clip container or viewport-sized mainCard
        if (bestParent === root && !node.meta?.isDecoration) {
          const clipHost = node._clipBox
            ? containers.find(cand => cand !== node && cand !== root && boxesMatch(cand.layout.boundingBox, node._clipBox, 6))
            : containers.find(cand => cand !== node && cand !== root && boxesMatch(cand.layout.boundingBox, viewport, 4));
          if (clipHost) {
            const cb = clipHost.layout.boundingBox;
            const nb = node.layout.boundingBox;
            const fitsXForVScroll = nb.x >= cb.x - 4 && nb.x + nb.width <= cb.x + cb.width + 6 && nb.y >= cb.y - 4;
            const fitsYForHScroll = nb.y >= cb.y - 4 && nb.y + nb.height <= cb.y + cb.height + 6 && nb.x >= cb.x - 4;
            if (fitsXForVScroll || (node._clipBox && fitsYForHScroll)) {
              bestParent = clipHost;
            }
          }
        }
      }
      bestParent.children = bestParent.children || [];
      bestParent.children.push(node);
    }

    // Container background absorption: absorb childless same-bounds filled layers into parent Box
    function absorbMatchingBackgrounds(node) {
      if (!node || !Array.isArray(node.children) || node.children.length === 0) return;
      const pBox = node.layout?.boundingBox;
      if (node.type === 'Box' && pBox && node.children.length >= 2) {
        const kept = [];
        for (const ch of node.children) {
          const isChildless = !ch.children || ch.children.length === 0;
          const hasFills = Boolean(ch.style?.fills?.length);
          const hasBorder = Boolean(ch.style?.border);
          const sameBounds = ch.layout?.boundingBox && boxesMatch(pBox, ch.layout.boundingBox, 3);
          if (isChildless && (hasFills || hasBorder) && sameBounds && (ch.type === 'Box' || ch.type === 'Vector')) {
            node.style = node.style || {};
            if (hasFills) node.style.fills = [...(node.style.fills || []), ...ch.style.fills];
            if (!node.style.borderRadius && ch.style.borderRadius) node.style.borderRadius = ch.style.borderRadius;
            if (!node.style.border && ch.style.border) node.style.border = ch.style.border;
            continue;
          }
          kept.push(ch);
        }
        node.children = kept;
      }
      node.children.forEach(absorbMatchingBackgrounds);
    }
    absorbMatchingBackgrounds(root);

    if (
      root.children.length === 1 &&
      root.children[0].type === 'Box' &&
      boxesMatch(root.children[0].layout.boundingBox, viewport, 4)
    ) {
      const mainCard = root.children[0];
      if (!mainCard.style?.fills?.length && root.style?.fills?.length) {
        mainCard.style = { ...(mainCard.style || {}), fills: root.style.fills };
      }
      mainCard.layout.height = { mode: 'hug' };
      mainCard.layout.minHeight = { mode: 'fixed', value: viewport.height };
      mainCard.layout.responsive = { policy: 'fluid' };
      return mainCard;
    }
    return root;
  }

  function groupByProjection(sortedNodes, posKey, sizeKey, overlapTol = 2) {
    const bands = [];
    let current = [sortedNodes[0]];
    let maxEnd = sortedNodes[0].layout.boundingBox[posKey] + sortedNodes[0].layout.boundingBox[sizeKey];

    for (let i = 1; i < sortedNodes.length; i++) {
      const prev = sortedNodes[i - 1];
      const n = sortedNodes[i];
      const start = n.layout.boundingBox[posKey];
      const prevStart = prev.layout.boundingBox[posKey];
      const end = start + n.layout.boundingBox[sizeKey];
      const isInlineLabelGraze =
        posKey === 'x' &&
        (start - prevStart) >= 12 &&
        (prev.type === 'Text' || n.type === 'Text' || prev.type === 'Vector' || n.type === 'Vector');
      const effTol = isInlineLabelGraze ? Math.max(overlapTol, 6) : overlapTol;
      if (start < maxEnd - effTol) {
        current.push(n);
        maxEnd = Math.max(maxEnd, end);
      } else {
        bands.push(current);
        current = [n];
        maxEnd = end;
      }
    }
    bands.push(current);
    return bands;
  }

  function splitBandIntoHorizontalClusters(bandNodes, gapThreshold = 24) {
    const sorted = [...bandNodes].sort((a, b) => a.layout.boundingBox.x - b.layout.boundingBox.x);
    const clusters = [];
    let current = [sorted[0]];
    let maxRight = sorted[0].layout.boundingBox.x + sorted[0].layout.boundingBox.width;

    for (let i = 1; i < sorted.length; i++) {
      const n = sorted[i];
      const gap = n.layout.boundingBox.x - maxRight;
      const isDivBoundary = n.type === 'Divider' || current.some(c => c.type === 'Divider');
      if (!isDivBoundary && gap <= gapThreshold) {
        current.push(n);
        maxRight = Math.max(maxRight, n.layout.boundingBox.x + n.layout.boundingBox.width);
      } else {
        clusters.push({ nodes: current, box: unionBox(current.map(c => c.layout.boundingBox)) });
        current = [n];
        maxRight = n.layout.boundingBox.x + n.layout.boundingBox.width;
      }
    }
    clusters.push({ nodes: current, box: unionBox(current.map(c => c.layout.boundingBox)) });
    return clusters;
  }

  function computeGaps(boxes, posKey, sizeKey) {
    const gaps = [];
    for (let i = 1; i < boxes.length; i++) {
      gaps.push(Math.max(0, round(boxes[i][posKey] - (boxes[i - 1][posKey] + boxes[i - 1][sizeKey]))));
    }
    return gaps;
  }

  function computePaddingInsets(parentBox, children, borderWidth = 0) {
    const u = unionBox(children.map(c => c.layout.boundingBox));
    const bw = Math.max(0, round(borderWidth));
    const top = Math.max(0, round(u.y - parentBox.y) - bw);
    let right = Math.max(0, round((parentBox.x + parentBox.width) - (u.x + u.width)) - bw);
    const bottom = Math.max(0, round((parentBox.y + parentBox.height) - (u.y + u.height)) - bw);
    const left = Math.max(0, round(u.x - parentBox.x) - bw);
    // Spatial conservation: for left-aligned containers where content leaves trailing whitespace,
    // clamp inflated right padding to left inset so cross-OS text/columns never falsely clip or squeeze.
    if (left > 0 && right > left * 1.5 && u.width <= parentBox.width * 0.90) {
      right = left;
    }
    if (top === 0 && right === 0 && bottom === 0 && left === 0) return undefined;
    return { top, right, bottom, left };
  }

  /** Apply heterogeneous gaps cleanly via base gap = minGap + per-child margin */
  function applyHeterogeneousSpacing(children, axis = 'y') {
    if (!children || children.length < 2) return 0;
    const posKey = axis === 'y' ? 'y' : 'x';
    const sizeKey = axis === 'y' ? 'height' : 'width';
    const boxes = children.map(c => c.layout.boundingBox);
    const gaps = computeGaps(boxes, posKey, sizeKey);
    const minGap = Math.min(...gaps);
    const maxGap = Math.max(...gaps);

    if (maxGap - minGap <= 4) {
      const avg = round(gaps.reduce((s, v) => s + v, 0) / gaps.length);
      return Math.max(0, avg);
    }

    const baseGap = Math.max(0, round(minGap));
    for (let i = 1; i < children.length; i++) {
      const extra = round(gaps[i - 1] - baseGap);
      if (extra >= 1) {
        const m = children[i].layout.margin || { top: 0, right: 0, bottom: 0, left: 0 };
        if (axis === 'y') m.top = (m.top || 0) + extra;
        else m.left = (m.left || 0) + extra;
        children[i].layout.margin = m;
      }
    }
    return baseGap;
  }

  function inferColumnCrossAlign(parentBox, children) {
    if (!children || children.length === 0) return 'stretch';
    const hasWide = children.some(c => c.layout.boundingBox.width >= parentBox.width * 0.78);
    if (hasWide) return 'stretch';

    const lefts = children.map(c => c.layout.boundingBox.x);
    const centers = children.map(c => c.layout.boundingBox.x + c.layout.boundingBox.width / 2);
    const rights = children.map(c => c.layout.boundingBox.x + c.layout.boundingBox.width);

    const spread = (arr) => Math.max(...arr) - Math.min(...arr);
    const lSpread = spread(lefts);
    const cSpread = spread(centers);
    const rSpread = spread(rights);

    if (lSpread <= 6 && lSpread <= cSpread && lSpread <= rSpread) return 'start';
    if (cSpread <= 6 && cSpread <= rSpread) return 'center';
    if (rSpread <= 6) return 'end';
    return 'start';
  }

  function inferRowCrossAlign(children) {
    if (!children || children.length <= 1) return 'center';
    const tops = children.map(c => c.layout.boundingBox.y);
    const centers = children.map(c => c.layout.boundingBox.y + c.layout.boundingBox.height / 2);
    const bottoms = children.map(c => c.layout.boundingBox.y + c.layout.boundingBox.height);

    const spread = (arr) => Math.max(...arr) - Math.min(...arr);
    const cSpread = spread(centers);
    const tSpread = spread(tops);
    const bSpread = spread(bottoms);

    // Baseline/bottom-aligned inline pairs (e.g. "4.5" + "m/s"): prefer 'end' when bottoms align tightly
    if (bSpread <= 1 && cSpread >= 2 && bSpread + 1.5 < cSpread && children.every(c => c.type === 'Text' || c.type === 'Vector')) {
      return 'end';
    }
    if (cSpread <= 4) return 'center';
    if (cSpread <= 8 && cSpread <= tSpread && cSpread <= bSpread) return 'center';
    if (tSpread <= 4 && tSpread < cSpread) return 'start';
    if (bSpread <= 4 && bSpread < cSpread) return 'end';
    return 'start';
  }

  function makeVirtualContainer(id, type, children, extraLayout = {}) {
    const box = unionBox(children.map(c => c.layout.boundingBox));
    return {
      id,
      type,
      _isVirtual: true,
      layout: {
        boundingBox: box,
        width: { mode: 'hug' },
        height: { mode: 'hug' },
        responsive: { policy: 'fluid' },
        ...extraLayout
      },
      meta: { renderMode: 'native' },
      children
    };
  }

  function buildCompositeMetricCell(topNodes, bottomNodes) {
    const topSorted = [...topNodes].sort((a, b) => a.layout.boundingBox.x - b.layout.boundingBox.x);
    const bottomSorted = [...bottomNodes].sort((a, b) => a.layout.boundingBox.x - b.layout.boundingBox.x);

    const topBox = unionBox(topSorted.map(n => n.layout.boundingBox));
    const bottomBox = unionBox(bottomSorted.map(n => n.layout.boundingBox));
    const vGap = Math.max(0, round(bottomBox.y - (topBox.y + topBox.height)));

    if (
      topSorted.length === 2 &&
      (topSorted[0].type === 'Vector' || topSorted[0].type === 'Image') &&
      topSorted[1].type === 'Text'
    ) {
      const icon = topSorted[0];
      const label = topSorted[1];
      const valNode = bottomSorted.length === 1 ? bottomSorted[0] : buildRowFromNodes(bottomSorted);
      const ib = icon.layout.boundingBox;
      const lb = label.layout.boundingBox;
      const vb = valNode.layout.boundingBox;

      const alignedWithLabel = Math.abs(vb.x - lb.x) <= 8 && vb.x >= ib.x + ib.width - 2;
      if (alignedWithLabel) {
        const hGap = Math.max(4, round(lb.x - (ib.x + ib.width)));
        const topY = Math.min(ib.y, lb.y);
        const iconTop = round(ib.y - topY);
        const labelTop = round(lb.y - topY);
        if (iconTop > 0) {
          icon.layout.margin = { top: iconTop, right: 0, bottom: 0, left: 0 };
        }
        const rightCol = makeVirtualContainer(
          `metric_text_${virtualCounter++}`,
          'Column',
          [label, valNode],
          {
            width: { mode: 'fill', weight: 1 },
            minWidth: { mode: 'fixed', value: 0 },
            alignItems: 'start',
            ...(labelTop > 0 ? { margin: { top: labelTop, right: 0, bottom: 0, left: 0 } } : {}),
            gap: Math.max(2, round(vb.y - (lb.y + lb.height)))
          }
        );
        return makeVirtualContainer(
          `metric_indented_${virtualCounter++}`,
          'Row',
          [icon, rightCol],
          {
            width: { mode: 'fill' },
            alignItems: 'start',
            gap: hGap
          }
        );
      }
    }

    const topEl = topSorted.length === 1 ? topSorted[0] : buildRowFromNodes(topSorted);
    const bottomEl = bottomSorted.length === 1 ? bottomSorted[0] : buildRowFromNodes(bottomSorted);

    const topCenterX = topBox.x + topBox.width / 2;
    const bottomCenterX = bottomBox.x + bottomBox.width / 2;
    const topRightX = topBox.x + topBox.width;
    const bottomRightX = bottomBox.x + bottomBox.width;

    let alignItems = 'start';
    if (Math.abs(bottomBox.x - topBox.x) <= 8) alignItems = 'start';
    else if (Math.abs(bottomCenterX - topCenterX) <= 8) alignItems = 'center';
    else if (Math.abs(bottomRightX - topRightX) <= 8) alignItems = 'end';

    return makeVirtualContainer(
      `metric_stack_${virtualCounter++}`,
      'Column',
      [topEl, bottomEl],
      {
        width: { mode: 'fill' },
        alignItems,
        gap: vGap
      }
    );
  }

  function buildRowFromNodes(nodes, parentWidth = 0, allowSplit = true) {
    if (nodes.length === 1) return nodes[0];
    const sorted = [...nodes].sort((a, b) => a.layout.boundingBox.x - b.layout.boundingBox.x);
    const boxes = sorted.map(n => n.layout.boundingBox);
    const gaps = computeGaps(boxes, 'x', 'width');
    const rowBox = unionBox(boxes);
    const isEdgeToEdge = parentWidth > 0 && rowBox.width >= parentWidth * 0.85;

    if (allowSplit && sorted.length >= 3 && isEdgeToEdge) {
      const sortedGaps = [...gaps].sort((a, b) => b - a);
      const maxGap = sortedGaps[0];
      const secondMaxGap = sortedGaps[1] ?? 0;
      if ((maxGap >= Math.max(48, parentWidth * 0.14) && maxGap >= Math.max(24, secondMaxGap * 1.4)) || maxGap >= 160) {
        const splitIdx = gaps.indexOf(maxGap);
        const leftPart = sorted.slice(0, splitIdx + 1);
        const rightPart = sorted.slice(splitIdx + 1);
        const leftNode = buildRowFromNodes(leftPart, 0, false);
        const rightNode = buildRowFromNodes(rightPart, 0, false);
        leftNode.layout.flexShrink = 1;
        leftNode.layout.minWidth = { mode: 'fixed', value: 0 };
        const align = inferRowCrossAlign([leftNode, rightNode]);
        return makeVirtualContainer(
          `row_split_${virtualCounter++}`,
          'Row',
          [leftNode, rightNode],
          {
            width: { mode: 'fill' },
            maxWidth: { mode: 'percent', value: 100 },
            justifyContent: 'space-between',
            alignItems: align,
            gap: 12
          }
        );
      }
    }

    const isSpaceBetween = allowSplit && sorted.length === 2 && isEdgeToEdge && gaps[0] >= 16;
    let alignItems = inferRowCrossAlign(sorted);

    // Coordinate conservation: only discard 'center' intent if a child drifts vertically by > 8px
    if (alignItems === 'center') {
      const rowCenterY = rowBox.y + rowBox.height / 2;
      const drifts = sorted.some(ch => {
        const predY = rowCenterY - ch.layout.boundingBox.height / 2;
        return Math.abs(predY - ch.layout.boundingBox.y) > 8;
      });
      if (drifts) alignItems = 'start';
    }

    // If alignItems is 'start' and a child's y differs by >= 1px from rowBox.y, preserve vertical offset via margin.top
    if (alignItems === 'start') {
      for (const ch of sorted) {
        const dy = round(ch.layout.boundingBox.y - rowBox.y);
        if (dy >= 1) {
          ch.layout.margin = { ...(ch.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 }), top: dy };
        }
      }
    }

    if (isSpaceBetween) {
      if (sorted[0].type === 'Text' || sorted[0].type === 'Column') {
        sorted[0].layout.flexShrink = 1;
        sorted[0].layout.minWidth = { mode: 'fixed', value: 0 };
      }
      return makeVirtualContainer(`row_${virtualCounter++}`, 'Row', sorted, {
        width: { mode: 'fill' },
        maxWidth: { mode: 'percent', value: 100 },
        alignItems,
        justifyContent: 'space-between',
        gap: 12
      });
    }

    // Equal-card Row spanning edge-to-edge (with or without vertical Dividers) -> flex fill(weight:1)
    const dividerNodes = sorted.filter(n => n.type === 'Divider');
    const contentNodes = sorted.filter(n => n.type !== 'Divider');
    const contentWidths = contentNodes.map(n => Math.max(1, n.layout.boundingBox.width));
    const minContentW = contentWidths.length ? Math.min(...contentWidths) : 1;
    const maxContentW = contentWidths.length ? Math.max(...contentWidths) : 1;

    let isDividedEqualRow = dividerNodes.length >= 1 &&
      dividerNodes.length === contentNodes.length - 1 &&
      contentNodes.length >= 2 &&
      contentNodes.every(n => n.type === 'Column' || n.type === 'Box') &&
      (parentWidth <= 0 || rowBox.width >= parentWidth * 0.68);

    let dividedSlotWidths = null;
    let dividedContentWidths = null;
    if (isDividedEqualRow) {
      dividedSlotWidths = [];
      dividedContentWidths = [];
      for (let idx = 0; idx < sorted.length; idx++) {
        const cur = sorted[idx];
        if (cur.type !== 'Divider') {
          const prevDiv = sorted[idx - 1];
          const nextDiv = sorted[idx + 1];
          const divStart = prevDiv ? (prevDiv.layout.boundingBox.x + prevDiv.layout.boundingBox.width) : cur.layout.boundingBox.x;
          const slotEnd = nextDiv
            ? nextDiv.layout.boundingBox.x
            : Math.max(cur.layout.boundingBox.x + cur.layout.boundingBox.width, divStart + (dividedSlotWidths[0] || cur.layout.boundingBox.width));
          const slotW = Math.max(1, round(slotEnd - divStart));
          dividedSlotWidths.push(slotW);
          const contentStart = cur.layout.boundingBox.x;
          dividedContentWidths.push(Math.max(1, round(slotEnd - contentStart)));
        }
      }
      const minSlot = Math.min(...dividedSlotWidths);
      const maxSlot = Math.max(...dividedSlotWidths);
      if (maxSlot - minSlot > Math.max(12, minSlot * 0.2)) {
        isDividedEqualRow = false;
      }
    }

    const isEqualCardRow = isEdgeToEdge &&
      sorted.length >= 2 &&
      sorted.every(n => n.type === 'Column' || n.type === 'Box') &&
      (maxContentW - minContentW <= Math.max(12, minContentW * 0.2));

    if (isEqualCardRow || isDividedEqualRow) {
      for (const card of contentNodes) {
        card.layout.width = { mode: 'fill', weight: 1 };
        card.layout.minWidth = { mode: 'fixed', value: 0 };
        card.layout.flexShrink = 1;
      }
      if (isDividedEqualRow && dividedContentWidths) {
        for (let idx = 0; idx < sorted.length; idx++) {
          const cur = sorted[idx];
          if (cur.type === 'Divider') {
            cur.layout.flexShrink = 0;
            const next = sorted[idx + 1];
            if (next) {
              const rGap = Math.max(0, round(next.layout.boundingBox.x - (cur.layout.boundingBox.x + cur.layout.boundingBox.width)));
              if (rGap > 0) {
                cur.layout.margin = { ...(cur.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 }), right: rGap };
              }
            }
          }
        }
        const minCw = Math.max(1, Math.min(...dividedContentWidths));
        const allNearEqual = dividedContentWidths.every(w => Math.abs(w - minCw) <= 4);
        contentNodes.forEach((card, ci) => {
          card.layout.width = {
            mode: 'fill',
            weight: allNearEqual ? 1 : round(dividedContentWidths[ci] / minCw, 2)
          };
        });
        const eqRow = makeVirtualContainer(`row_${virtualCounter++}`, 'Row', sorted, {
          width: { mode: 'fill' },
          maxWidth: { mode: 'percent', value: 100 },
          alignItems,
          gap: 0
        });
        eqRow._isEqualColRow = true;
        return eqRow;
      }
      const gap = applyHeterogeneousSpacing(sorted, 'x');
      const eqRow = makeVirtualContainer(`row_${virtualCounter++}`, 'Row', sorted, {
        width: { mode: 'fill' },
        maxWidth: { mode: 'percent', value: 100 },
        alignItems,
        gap
      });
      eqRow._isEqualColRow = true;
      return eqRow;
    }

    const gap = applyHeterogeneousSpacing(sorted, 'x');
    return makeVirtualContainer(`row_${virtualCounter++}`, 'Row', sorted, {
      width: { mode: 'hug' },
      maxWidth: { mode: 'percent', value: 100 },
      alignItems,
      gap
    });
  }

  function isGridEligibleBand(band, parentBox) {
    if (band.length === 1) {
      const only = band[0];
      if (only.type === 'Divider') return false;
      if (only.layout.boundingBox.width >= parentBox.width * 0.65) return false;
    }
    return true;
  }

  function assembleGridNode(rawRows, trackMeta, runBands, parentBox, buildCellFn) {
    const colCount = trackMeta.length;
    const semanticRows = [];
    for (let r = 0; r < rawRows.length; r++) {
      const curr = rawRows[r];
      const next = rawRows[r + 1];

      let canMergeMetricRow = false;
      if (next && !curr.macroMode && !next.macroMode) {
        const vGap = next.box.y - (curr.box.y + curr.box.height);
        if (vGap >= -2 && vGap <= 16) {
          let hasAnyMetricPair = false;
          let allNextColsValid = true;
          for (let c = 0; c < colCount; c++) {
            const topNodes = curr.cells[c];
            const botNodes = next.cells[c];
            if (botNodes.length > 0) {
              const topHasIconAndText = topNodes.some(n => n.type === 'Vector' || n.type === 'Image') && topNodes.some(n => n.type === 'Text');
              const botOnlyText = botNodes.every(n => n.type === 'Text');
              if (topHasIconAndText && botOnlyText) {
                hasAnyMetricPair = true;
              } else {
                allNextColsValid = false;
                break;
              }
            }
          }
          canMergeMetricRow = hasAnyMetricPair && allNextColsValid;
        }
      }

      if (canMergeMetricRow) {
        const mergedCells = [];
        for (let c = 0; c < colCount; c++) {
          if (curr.spannedSkip.has(c)) continue;
          const topNodes = curr.cells[c];
          const botNodes = next.cells[c];
          if (topNodes.length > 0 && botNodes.length > 0) {
            const cell = buildCompositeMetricCell(topNodes, botNodes);
            if (curr.spans[c] > 1) cell.layout.colSpan = curr.spans[c];
            mergedCells.push({ colIdx: c, span: curr.spans[c], node: cell });
          } else if (topNodes.length > 0) {
            const cell = buildCellFn(topNodes);
            if (curr.spans[c] > 1) cell.layout.colSpan = curr.spans[c];
            mergedCells.push({ colIdx: c, span: curr.spans[c], node: cell });
          } else {
            mergedCells.push({ colIdx: c, span: 1, node: null });
          }
        }
        semanticRows.push({ entries: mergedCells, box: unionBox([curr.box, next.box]) });
        r++;
      } else {
        const entries = [];
        for (let c = 0; c < colCount; c++) {
          if (curr.spannedSkip.has(c)) continue;
          const nodes = curr.cells[c];
          if (nodes.length === 0) {
            entries.push({ colIdx: c, span: 1, node: null });
          } else {
            const cell = buildCellFn(nodes);
            if (curr.spans[c] > 1) cell.layout.colSpan = curr.spans[c];
            entries.push({ colIdx: c, span: curr.spans[c], node: cell });
          }
        }
        semanticRows.push({ entries, box: curr.box });
      }
    }

    const gridBox = unionBox(runBands.flat().map(n => n.layout.boundingBox));
    const contentLeft = trackMeta[0].startX;
    const leftPad = Math.max(0, contentLeft - parentBox.x);
    const actualRightPad = Math.max(0, (parentBox.x + parentBox.width) - (gridBox.x + gridBox.width));
    const rightMarginEstimate = leftPad > 0 ? Math.min(leftPad, actualRightPad) : actualRightPad;
    const contentWidth = Math.max(gridBox.width, (parentBox.x + parentBox.width) - contentLeft - rightMarginEstimate);
    const colGap = colCount >= 2 ? Math.min(16, Math.max(8, round(trackMeta[1].startX - trackMeta[0].maxX))) : 16;
    const availForTracks = Math.max(1, contentWidth - (colCount - 1) * colGap);

    const colShares = [];
    for (let c = 0; c < colCount; c++) {
      const start = trackMeta[c].startX;
      const end = c < colCount - 1 ? trackMeta[c + 1].startX : contentLeft + contentWidth;
      const trackSpan = c < colCount - 1 ? Math.max(1, (end - start) - colGap) : Math.max(1, end - start);
      colShares.push(Math.max(0.15, trackSpan / availForTracks));
    }

    const avgShare = 1 / colCount;
    const isNearEqual = colShares.every(s => Math.abs(s - avgShare) <= 0.02);
    const templateColumns = isNearEqual
      ? Array.from({ length: colCount }, () => '1fr')
      : colShares.map(s => `${Math.max(15, round(s * 100))}fr`);

    const rowGaps = computeGaps(semanticRows.map(r => r.box), 'y', 'height');
    let avgRowGap = 14;
    if (rowGaps.length > 0) {
      const minRowGap = Math.max(0, Math.min(...rowGaps));
      const maxRowGap = Math.max(...rowGaps);
      if (maxRowGap - minRowGap > 4) {
        avgRowGap = round(minRowGap);
        for (let r = 1; r < semanticRows.length; r++) {
          const extra = round(rowGaps[r - 1] - avgRowGap);
          if (extra > 1) {
            semanticRows[r].extraTopMargin = extra;
          }
        }
      } else {
        avgRowGap = Math.max(0, round(rowGaps.reduce((s, v) => s + v, 0) / rowGaps.length));
      }
    }

    const gridChildren = [];
    for (const row of semanticRows) {
      const rowExtraTop = row.extraTopMargin || 0;
      for (const entry of row.entries) {
        const c = entry.colIdx;
        const cell = entry.node;
        if (cell) {
          cell.layout.minWidth = { mode: 'fixed', value: 0 };
          if (cell.type === 'Box' && !cell.children?.length) {
            cell.layout.width = { mode: 'fill' };
          }
          if (!/^(metric_indented_|metric_stack_)/.test(cell.id)) {
            const cellDx = round(cell.layout.boundingBox.x - trackMeta[c].startX);
            if (cellDx > 3) {
              cell.layout.margin = {
                ...(cell.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 }),
                left: (cell.layout.margin?.left || 0) + cellDx
              };
            }
          }
          if (rowExtraTop > 0) {
            cell.layout.margin = {
              ...(cell.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 }),
              top: (cell.layout.margin?.top || 0) + rowExtraTop
            };
          }
          gridChildren.push(cell);
        } else {
          gridChildren.push({
            id: `spacer_${virtualCounter++}`,
            type: 'Spacer',
            layout: {
              boundingBox: { x: trackMeta[c].startX, y: row.box.y, width: 1, height: 1 },
              ...(rowExtraTop > 0 ? { margin: { top: rowExtraTop, right: 0, bottom: 0, left: 0 } } : {}),
              responsive: { policy: 'fluid' }
            },
            meta: { renderMode: 'native' }
          });
        }
      }
    }

    return {
      id: `grid_${virtualCounter++}`,
      type: 'Grid',
      layout: {
        boundingBox: gridBox,
        width: { mode: 'fill' },
        height: { mode: 'hug' },
        rowGap: Math.max(0, avgRowGap),
        columnGap: colGap,
        responsive: { policy: 'fluid' },
        grid: {
          templateColumns,
          justifyItems: 'stretch'
        },
        alignItems: 'center'
      },
      meta: { renderMode: 'native' },
      children: gridChildren
    };
  }

  /**
   * Macro-gutter column Grid fallback: groups stacked dashboard columns separated by wide
   * vertical whitespace gutters when tight 24px clustering splits composite sub-blocks.
   */
  function tryBuildMacroColumnGrid(runBands, parentBox) {
    if (runBands.length < 2) return null;
    const allNodes = runBands.flat();
    const sortedX = [...allNodes].sort((a, b) => a.layout.boundingBox.x - b.layout.boundingBox.x);
    if (sortedX.length < 4) return null;

    const gutterPad = Math.max(32, round(parentBox.width * 0.04));
    const macroCols = [];
    let cur = {
      minX: sortedX[0].layout.boundingBox.x,
      maxX: sortedX[0].layout.boundingBox.x + sortedX[0].layout.boundingBox.width,
      nodes: [sortedX[0]]
    };
    for (let i = 1; i < sortedX.length; i++) {
      const nb = sortedX[i].layout.boundingBox;
      if (nb.x <= cur.maxX + gutterPad) {
        cur.maxX = Math.max(cur.maxX, nb.x + nb.width);
        cur.nodes.push(sortedX[i]);
      } else {
        macroCols.push(cur);
        cur = { minX: nb.x, maxX: nb.x + nb.width, nodes: [sortedX[i]] };
      }
    }
    macroCols.push(cur);
    if (macroCols.length < 2 || macroCols.length > 6) return null;

    const colCount = macroCols.length;
    const colRowCounts = Array.from({ length: colCount }, () => 0);
    let multiColRows = 0;

    const rawRows = [];
    for (const band of runBands) {
      const rowCells = Array.from({ length: colCount }, () => []);
      const rowSpans = Array.from({ length: colCount }, () => 1);
      const spannedSkip = new Set();
      let rowHits = 0;

      for (const n of band) {
        const nb = n.layout.boundingBox;
        const hits = [];
        for (let c = 0; c < colCount; c++) {
          if (nb.x <= macroCols[c].maxX + 4 && (nb.x + nb.width) >= macroCols[c].minX - 4) {
            hits.push(c);
          }
        }
        if (hits.length !== 1) return null;
        const c = hits[0];
        if (rowCells[c].length === 0) rowHits++;
        rowCells[c].push(n);
      }

      if (rowHits >= 2) multiColRows++;
      for (let c = 0; c < colCount; c++) {
        if (rowCells[c].length > 0) colRowCounts[c]++;
      }
      rawRows.push({
        macroMode: true,
        cells: rowCells,
        spans: rowSpans,
        spannedSkip,
        box: unionBox(band.map(n => n.layout.boundingBox))
      });
    }

    // Reject macro-grid if a column mixes drastically misaligned X starts (e.g. a right-aligned value 294px above a 217px sub-column)
    for (let c = 0; c < colCount; c++) {
      const cellStartXs = rawRows
        .filter(r => r.cells[c].length > 0)
        .map(r => Math.min(...r.cells[c].map(n => n.layout.boundingBox.x)));
      if (cellStartXs.length >= 2 && (Math.max(...cellStartXs) - Math.min(...cellStartXs)) > 48) {
        return null;
      }
    }

    if (multiColRows < 2 || colRowCounts.some(cnt => cnt < 2)) return null;

    const trackMeta = macroCols.map(col => ({
      minX: col.minX,
      maxX: col.maxX,
      startX: col.minX
    }));

    return assembleGridNode(rawRows, trackMeta, runBands, parentBox, (nodes) => {
      if (nodes.length === 1) return nodes[0];
      return inferLayoutTree(makeVirtualContainer(`grid_cell_${virtualCounter++}`, 'Box', nodes), false);
    });
  }

  function tryBuildGridBlock(runBands, parentBox) {
    if (runBands.length < 2) return null;

    const bandClusters = runBands.map(b => splitBandIntoHorizontalClusters(b, 24));
    // Do not absorb trailing single-cluster list rows (e.g. alarm rows below a 2-col section) into a Grid with Spacers
    let trimmedLen = bandClusters.length;
    while (trimmedLen > 0 && bandClusters[trimmedLen - 1].length < 2) {
      trimmedLen--;
    }
    if (trimmedLen < runBands.length) {
      if (trimmedLen < 2) return null;
      const subGrid = tryBuildGridBlock(runBands.slice(0, trimmedLen), parentBox);
      if (subGrid) subGrid._consumedBandCount = trimmedLen;
      return subGrid;
    }

    const multiColRows = bandClusters.filter(cs => cs.length >= 2).length;
    if (multiColRows < 2) return tryBuildMacroColumnGrid(runBands, parentBox);

    // If every row is a key-value form pair (Text label + Box/Row value field), keep them as
    // independent row-by-row Rows stacked in the parent Column instead of fusing into one Grid.
    const allKeyValuePairs = bandClusters.every(cs =>
      cs.length === 2 &&
      cs[0].nodes.length === 1 && cs[0].nodes[0].type === 'Text' &&
      cs[1].nodes.length === 1 && (cs[1].nodes[0].type === 'Box' || cs[1].nodes[0].type === 'Row')
    );
    if (allKeyValuePairs) return null;

    const allClusters = bandClusters.flatMap((cs, rowIdx) =>
      cs.map(c => ({ ...c, rowIdx }))
    ).sort((a, b) => a.box.x - b.box.x);

    const tracks = [];
    let cur = [allClusters[0]];
    let maxRight = allClusters[0].box.x + allClusters[0].box.width;

    for (let i = 1; i < allClusters.length; i++) {
      const c = allClusters[i];
      if (c.box.x <= maxRight + 20) {
        cur.push(c);
        maxRight = Math.max(maxRight, c.box.x + c.box.width);
      } else {
        tracks.push(cur);
        cur = [c];
        maxRight = c.box.x + c.box.width;
      }
    }
    tracks.push(cur);

    if (tracks.length < 2 || tracks.length > 8) return tryBuildMacroColumnGrid(runBands, parentBox);

    const trackMeta = [];
    for (const tr of tracks) {
      const uniqueRows = new Set(tr.map(c => c.rowIdx));
      if (uniqueRows.size < 2) return tryBuildMacroColumnGrid(runBands, parentBox);
      const xs = tr.map(c => c.box.x);
      if (Math.max(...xs) - Math.min(...xs) > 34) return tryBuildMacroColumnGrid(runBands, parentBox);
      const tBox = unionBox(tr.map(c => c.box));
      trackMeta.push({ minX: tBox.x, maxX: tBox.x + tBox.width, startX: Math.min(...xs) });
    }

    const colCount = tracks.length;
    const rawRows = runBands.map((_, rowIdx) => {
      const rowCells = Array.from({ length: colCount }, () => []);
      const rowSpans = Array.from({ length: colCount }, () => 1);
      const spannedSkip = new Set();
      for (const c of bandClusters[rowIdx]) {
        const cStart = trackMeta.findIndex(t => Math.abs(c.box.x - t.minX) <= 24 || (c.box.x >= t.minX - 6 && c.box.x <= t.maxX + 6));
        if (cStart === -1) return null;
        let cEnd = cStart;
        for (let tIdx = cStart; tIdx < colCount; tIdx++) {
          if (c.box.x + c.box.width > trackMeta[tIdx].maxX + 8 && tIdx + 1 < colCount && c.box.x + c.box.width >= trackMeta[tIdx + 1].minX - 6) {
            cEnd = tIdx + 1;
          } else if (c.box.x + c.box.width <= trackMeta[tIdx].maxX + 12) {
            cEnd = tIdx;
            break;
          }
        }
        if (c.box.x + c.box.width > trackMeta[cEnd].maxX + 12) return null;
        if (rowCells[cStart].length > 0 || spannedSkip.has(cStart)) return null;
        rowCells[cStart].push(...c.nodes);
        const span = cEnd - cStart + 1;
        rowSpans[cStart] = span;
        for (let k = cStart + 1; k <= cEnd; k++) spannedSkip.add(k);
      }
      return { cells: rowCells, spans: rowSpans, spannedSkip, box: unionBox(runBands[rowIdx].map(n => n.layout.boundingBox)) };
    });

    if (rawRows.some(r => r === null)) return tryBuildMacroColumnGrid(runBands, parentBox);

    return assembleGridNode(rawRows, trackMeta, runBands, parentBox, (nodes) =>
      nodes.length === 1 ? nodes[0] : buildRowFromNodes(nodes)
    );
  }

  function adaptPillOrButtonSizing(node) {
    const bb = node.layout.boundingBox;
    const isCompactContainer = bb.width <= 180 && bb.height <= 56;
    const onlySimpleContent = node.children && node.children.every(c => c.type === 'Text' || c.type === 'Vector' || c.type === 'Box');
    const isSwitch = /switch|toggle/i.test(node.name || node.meta?.groupId || '');
    if (isSwitch) return;

    if (isCompactContainer && onlySimpleContent) {
      node.layout.width = { mode: 'hug' };
      node.layout.height = { mode: 'hug' };
      node.layout.minWidth = { mode: 'fixed', value: bb.width };
      node.layout.maxWidth = { mode: 'fixed', value: Math.max(bb.width, 180) };
      node.layout.minHeight = { mode: 'fixed', value: bb.height };
      node.layout.flexShrink = 0;
    }
  }

  /**
   * Separate floating corner badges / overlapping overlays from flow children
   * so parent stays Column/Row instead of degrading into a raw Stack.
   */
  function separateFloatingOverlays(pBox, children) {
    if (!children || children.length < 2) return { flow: children, overlays: [] };
    const flow = [];
    const overlays = [];

    for (let i = 0; i < children.length; i++) {
      const cand = children[i];
      if (cand.meta?.isDecoration) {
        overlays.push(cand);
        continue;
      }
      const cb = cand.layout.boundingBox;
      const pArea = Math.max(1, pBox.width * pBox.height);
      const cbArea = cb.width * cb.height;
      const isSmall = cb.width <= pBox.width * 0.35 && cb.height <= pBox.height * 0.4;
      const isEdgeCap = cbArea <= pArea * 0.20 && (cb.width <= pBox.width * 0.25 || cb.height <= pBox.height * 0.25);
      const isNamedBadge = /^(badge|float|tag_corner|corner)/i.test(cand.name || '');

      // Large Vector backdrop (e.g. chart gridlines) overlapping >= 4 smaller flow siblings:
      // separate the backdrop as an overlay behind flow so the chart bars/rows stay in clean Flex flow.
      const overlappedSmallCount = cand.type === 'Vector' && cb.width >= pBox.width * 0.45 && cb.height >= pBox.height * 0.30
        ? children.filter((other, idx) =>
            idx !== i &&
            !other.meta?.isDecoration &&
            boxesOverlap(cb, other.layout.boundingBox, -1) &&
            (other.layout.boundingBox.width * other.layout.boundingBox.height) < cbArea * 0.45
          ).length
        : 0;
      const isLargeBackdrop = cand.meta?.isBackdrop || overlappedSmallCount >= 4;
      if (isLargeBackdrop) {
        cand.meta = { ...(cand.meta || {}), isBackdrop: true };
        overlays.push(cand);
        continue;
      }

      // Check 2D overlap with any non-decoration sibling, or corner badge offset vertically from same-Y siblings
      const overlapsOther = children.some((other, idx) => {
        if (idx === i || other.meta?.isDecoration || other.meta?.isBackdrop) return false;
        const ob = other.layout.boundingBox;
        // Do not treat smaller items as overlays if they only overlap a large Vector backdrop
        if (other.type === 'Vector' && ob.width >= pBox.width * 0.45 && ob.height >= pBox.height * 0.30) return false;
        if (!boxesOverlap(cb, ob, -1) || (cb.width * cb.height) >= (ob.width * ob.height) * 0.45) return false;
        // Adjacent inline Text label grazing a Box/Row edge horizontally (e.g. "时间：" beside input box)
        if (cand.type === 'Text' && (other.type === 'Box' || other.type === 'Row' || other.type === 'Column' || other.type === 'Stack')) {
          const hOverlap = Math.min(cb.x + cb.width, ob.x + ob.width) - Math.max(cb.x, ob.x);
          const mostlyOutside = cb.x < ob.x || (cb.x + cb.width) > (ob.x + ob.width);
          if (mostlyOutside && hOverlap <= 8 && hOverlap < cb.width * 0.35) return false;
        }
        return true;
      });

      const protrudesOutside =
        boxesOverlap(cb, pBox, -1) &&
        cb.x >= pBox.x - 16 &&
        cb.x + cb.width <= pBox.x + pBox.width + 16 &&
        cb.y >= pBox.y - 16 &&
        cb.y + cb.height <= pBox.y + pBox.height + 16 &&
        (
          cb.x < pBox.x - 0.5 ||
          cb.x + cb.width > pBox.x + pBox.width + 0.5 ||
          cb.y < pBox.y - 0.5 ||
          cb.y + cb.height > pBox.y + pBox.height + 0.5
        );

      const nearRightOrTopCorner =
        (pBox.x + pBox.width) - (cb.x + cb.width) <= 24 &&
        (cb.y - pBox.y) <= 24;
      const yConflictsWithDifferentTop = children.some((other, idx) => {
        if (idx === i || other.meta?.isDecoration) return false;
        const ob = other.layout.boundingBox;
        const yOverlap = !(cb.y + cb.height <= ob.y + 1 || ob.y + ob.height <= cb.y + 1);
        return yOverlap && Math.abs(cb.y - ob.y) >= 8;
      });

      const pX = pBox.x || 0;
      const pY = pBox.y || 0;
      const isChildless = !cand.children || cand.children.length === 0;
      const isVerticalScrollbar = isChildless && !protrudesOutside &&
        cb.width <= 14 &&
        cb.height >= 60 &&
        cb.height >= pBox.height * 0.22 &&
        (pX + pBox.width) - (cb.x + cb.width) <= 20;
      const isHorizontalScrollbar = isChildless && !protrudesOutside &&
        cb.height <= 14 &&
        cb.width >= 60 &&
        cb.width >= pBox.width * 0.22 &&
        (pY + pBox.height) - (cb.y + cb.height) <= 20;

      if (isVerticalScrollbar || isHorizontalScrollbar) {
        cand._absorbedScrollbarAxis = isVerticalScrollbar ? 'vertical' : 'horizontal';
        overlays.push(cand);
      } else if ((isSmall && (overlapsOther || (isNamedBadge && nearRightOrTopCorner && yConflictsWithDifferentTop))) || ((isSmall || isEdgeCap) && protrudesOutside)) {
        overlays.push(cand);
      } else {
        flow.push(cand);
      }
    }

    if (flow.length === 0) return { flow: children, overlays: [] };
    return { flow, overlays };
  }

  function applyFloatingAnchor(overlay, pBox, zIdx, minFlowOrder = 999999) {
    const ob = overlay.layout.boundingBox;
    if (overlay.meta?.isDecoration) {
      overlay.layout.position = 'absolute';
      overlay.layout.inset = {
        top: round(ob.y - pBox.y),
        left: round(ob.x - pBox.x)
      };
      const order = overlay._paintOrder !== undefined ? overlay._paintOrder : 999999;
      const isUnderlay = overlay.type === 'Box' || order < minFlowOrder;
      overlay._isUnderlay = isUnderlay;
      overlay.layout.zIndex = isUnderlay ? 0 : Math.max(10, zIdx);
      return;
    }
    overlay._isUnderlay = false;
    const pX = pBox.x || 0;
    const pY = pBox.y || 0;
    const leftDist = round(ob.x - pX);
    const rightDist = round((pX + pBox.width) - (ob.x + ob.width));
    const topDist = round(ob.y - pY);
    const bottomDist = round((pY + pBox.height) - (ob.y + ob.height));

    const inset = {};
    if (rightDist < leftDist && rightDist <= 40) inset.right = rightDist >= -12 ? rightDist : Math.max(0, rightDist);
    else inset.left = leftDist >= -12 ? leftDist : Math.max(0, leftDist);

    if (bottomDist < topDist && bottomDist <= 40) inset.bottom = bottomDist >= -12 ? bottomDist : Math.max(0, bottomDist);
    else inset.top = topDist >= -12 ? topDist : Math.max(0, topDist);

    overlay.layout.position = 'absolute';
    overlay.layout.inset = inset;
    overlay.layout.zIndex = Math.max(10, zIdx);
  }

  function assembleLayeredChildren(flowItems, overlays, pBox) {
    if (!overlays || overlays.length === 0) return flowItems;
    const flowOrders = flowItems
      .map(n => n._paintOrder)
      .filter(v => v !== undefined);
    const minFlowOrder = flowOrders.length ? Math.min(...flowOrders) : 999999;

    overlays.forEach((ov, idx) => applyFloatingAnchor(ov, pBox, 10 + idx, minFlowOrder));
    const underlays = overlays.filter(o => o._isUnderlay);
    const topOverlays = overlays.filter(o => !o._isUnderlay);

    if (underlays.length > 0) {
      for (const fl of flowItems) {
        if (fl.layout.position !== 'absolute') {
          fl.layout.position = fl.layout.position || 'relative';
          if (fl.layout.zIndex === undefined) fl.layout.zIndex = 1;
        }
      }
    }
    return [...underlays, ...flowItems, ...topOverlays];
  }

  /**
   * Compile-time 1:1 4-box (x, y, width, height) conservation check for inferred Column/Row containers.
   * Returns false if Flex flow would drift, resize, or clip any child or container height by > tol px.
   */
  function checkFlowConservation(container, pBox, pBorderW = 0, tol = 4) {
    if (!container || (container.type !== 'Column' && container.type !== 'Row')) return true;
    const flowChildren = (container.children || []).filter(c => c.layout?.position !== 'absolute');
    if (flowChildren.length === 0) return true;

    const bw = Math.max(0, round(pBorderW));
    const pad = container.layout.padding || {};
    const padL = pad.left || 0;
    const padT = pad.top || 0;
    const padR = pad.right || 0;
    const padB = pad.bottom || 0;
    const contentX = pBox.x + bw + padL;
    const contentY = pBox.y + bw + padT;
    const innerW = Math.max(1, pBox.width - bw * 2 - padL - padR);
    const innerH = Math.max(1, pBox.height - bw * 2 - padT - padB);
    const gap = container.layout.gap || 0;

    const checkVirtualChild = (ch, chBox) => {
      if (ch._isVirtual && (ch.type === 'Row' || ch.type === 'Column')) {
        return checkFlowConservation(ch, chBox, 0, tol);
      }
      return true;
    };

    if (container.type === 'Row') {
      if (container.layout.justifyContent === 'space-between' && flowChildren.length >= 2) {
        const first = flowChildren[0];
        const last = flowChildren[flowChildren.length - 1];
        const fLeft = contentX + (first.layout.margin?.left || 0);
        const lRight = contentX + innerW - (last.layout.margin?.right || 0) - last.layout.boundingBox.width;
        if (Math.abs(fLeft - first.layout.boundingBox.x) > tol || Math.abs(lRight - last.layout.boundingBox.x) > tol) {
          return false;
        }
        for (const ch of flowChildren) {
          const cb = ch.layout.boundingBox;
          const predY = container.layout.alignItems === 'center'
            ? contentY + (innerH - cb.height) / 2
            : container.layout.alignItems === 'end'
              ? contentY + innerH - cb.height
              : contentY + (ch.layout.margin?.top || 0);
          if (Math.abs(predY - cb.y) > tol) return false;
          if (!checkVirtualChild(ch, cb)) return false;
        }
        return true;
      }

      let availFlexW = innerW - gap * Math.max(0, flowChildren.length - 1);
      let totalWeight = 0;
      for (const ch of flowChildren) {
        const mL = ch.layout.margin?.left || 0;
        const mR = ch.layout.margin?.right || 0;
        availFlexW -= (mL + mR);
        if (ch.layout.width?.mode === 'fill') {
          totalWeight += (ch.layout.width.weight || 1);
        } else {
          availFlexW -= ch.layout.boundingBox.width;
        }
      }
      availFlexW = Math.max(0, availFlexW);

      let curX = contentX;
      if (container.layout.justifyContent === 'center' || container.layout.justifyContent === 'end') {
        let totalRowW = gap * Math.max(0, flowChildren.length - 1);
        for (const ch of flowChildren) {
          const mL = ch.layout.margin?.left || 0;
          const mR = ch.layout.margin?.right || 0;
          const w = ch.layout.width?.mode === 'fill' && totalWeight > 0
            ? availFlexW * ((ch.layout.width.weight || 1) / totalWeight)
            : ch.layout.boundingBox.width;
          totalRowW += mL + w + mR;
        }
        const freeW = innerW - totalRowW;
        if (container.layout.justifyContent === 'center') curX = contentX + freeW / 2;
        else curX = contentX + freeW;
      }

      for (const ch of flowChildren) {
        const cb = ch.layout.boundingBox;
        const mL = ch.layout.margin?.left || 0;
        const mR = ch.layout.margin?.right || 0;
        const mT = ch.layout.margin?.top || 0;
        const predX = curX + mL;
        const predW = ch.layout.width?.mode === 'fill' && totalWeight > 0
          ? availFlexW * ((ch.layout.width.weight || 1) / totalWeight)
          : cb.width;
        const predY = container.layout.alignItems === 'center'
          ? contentY + (innerH - cb.height) / 2
          : container.layout.alignItems === 'end'
            ? contentY + innerH - cb.height
            : contentY + mT;
        if (cb.x < pBox.x - 2 || cb.y < pBox.y - 2) return false;
        if (Math.abs(predX - cb.x) > tol || Math.abs(predY - cb.y) > tol) return false;
        if (ch.type !== 'Text' && !ch._isVirtual && ch.layout.width?.mode === 'fill' && Math.abs(predW - cb.width) > tol) {
          return false;
        }
        if (container.layout.clipsContent && predX + predW > pBox.x + pBox.width + 2) return false;
        if (!checkVirtualChild(ch, { x: predX, y: predY, width: predW, height: cb.height })) return false;
        curX = predX + predW + mR + gap;
      }
      return true;
    }

    // Column
    let curY = contentY;
    for (const ch of flowChildren) {
      const cb = ch.layout.boundingBox;
      const mL = ch.layout.margin?.left || 0;
      const mR = ch.layout.margin?.right || 0;
      const mT = ch.layout.margin?.top || 0;
      const mB = ch.layout.margin?.bottom || 0;
      const predY = curY + mT;
      const predW = ch.layout.width?.mode === 'fill' ? Math.max(1, innerW - mL - mR) : cb.width;
      const predX = container.layout.alignItems === 'center'
        ? contentX + (innerW - predW) / 2
        : container.layout.alignItems === 'end'
          ? contentX + innerW - predW - mR
          : contentX + mL;
      if (Math.abs(predX - cb.x) > tol || Math.abs(predY - cb.y) > tol) return false;
      if (ch.type !== 'Text' && ch.type !== 'Divider' && ch.type !== 'Grid' && !ch._isVirtual && ch.layout.width?.mode === 'fill' && Math.abs(predW - cb.width) > tol) {
        return false;
      }
      if (container.layout.clipsContent && predY + cb.height > pBox.y + pBox.height + 2) return false;
      if (!checkVirtualChild(ch, { x: predX, y: predY, width: predW, height: cb.height })) return false;
      curY = predY + cb.height + mB + gap;
    }
    const usedH = (curY - gap) + padB + bw - pBox.y;
    if (container.layout.clipsContent && usedH > pBox.height + 2) return false;
    return true;
  }

  function promoteToExactStack(node, originalChildren, pBox) {
    node.type = 'Stack';
    node.layout.width = { mode: 'fixed', value: pBox.width };
    node.layout.height = { mode: 'fixed', value: pBox.height };
    node.layout.position = 'relative';
    delete node.layout.padding;
    delete node.layout.gap;
    delete node.layout.alignItems;
    delete node.layout.justifyContent;
    delete node.layout.minHeight;

    const ordered = [...originalChildren].sort((a, b) => (a._paintOrder || 0) - (b._paintOrder || 0));
    ordered.forEach((child, idx) => {
      const cb = child.layout.boundingBox;
      delete child.layout.margin;
      delete child.layout.flexShrink;
      delete child.layout.flexGrow;
      if (child.layout.width?.mode === 'fill') {
        child.layout.width = child.type === 'Text' ? { mode: 'hug' } : { mode: 'fixed', value: cb.width };
      }
      if (child.layout.height?.mode === 'fill') {
        child.layout.height = child.type === 'Text' ? { mode: 'hug' } : { mode: 'fixed', value: cb.height };
      }
      child.layout.position = 'absolute';
      child.layout.inset = {
        top: round(cb.y - pBox.y),
        left: round(cb.x - pBox.x)
      };
      child.layout.zIndex = idx + 1;
    });
    node.children = ordered;
    return node;
  }

  /** Detect Switch widget pattern */
  function tryRecognizeSwitch(node) {
    const labelHint = `${node.name || ''} ${node.meta?.groupId || ''}`;
    const bb = node.layout.boundingBox;
    if (
      /switch|toggle/i.test(labelHint) &&
      bb.width <= 72 &&
      bb.height <= 40 &&
      node.children?.length === 1 &&
      node.children[0].style?.borderRadius?.topLeft >= 9999
    ) {
      node.type = 'Switch';
      node.layout.width = { mode: 'fixed', value: bb.width };
      node.layout.height = { mode: 'fixed', value: bb.height };
      node.layout.flexShrink = 0;
      node.layout.responsive = { policy: 'fixed' };
      const thumb = node.children[0];
      const thumbCenter = thumb.layout.boundingBox.x + thumb.layout.boundingBox.width / 2;
      const trackCenter = bb.x + bb.width / 2;
      node.meta.interactive = {
        kind: 'switch',
        stateKey: node.name || node.id,
        defaultChecked: thumbCenter >= trackCenter
      };
      return true;
    }
    return false;
  }

  /** Recognize equal-slot Segmented Control / Tab bar containers */
  function tryRecognizeSegmentedBar(node, pBorderW = 0) {
    const bb = node.layout.boundingBox;
    if (bb.width < 160 || bb.height > 64 || !node.children || node.children.length < 2 || node.children.length > 5) {
      return false;
    }
    const n = node.children.length;
    const sorted = [...node.children].sort((a, b) => a.layout.boundingBox.x - b.layout.boundingBox.x);
    const slotW = bb.width / n;
    const hasContainerSlot = sorted.some(c => c.type === 'Box' || c.type === 'Row');
    if (!hasContainerSlot) return false;

    for (let i = 0; i < n; i++) {
      const cb = sorted[i].layout.boundingBox;
      const cx = cb.x + cb.width / 2;
      const expectedCenter = bb.x + (i + 0.5) * slotW;
      if (Math.abs(cx - expectedCenter) > 12) return false;
      if (cb.width > slotW + 8) return false;
    }

    const bw = Math.max(0, round(pBorderW));
    const activeSlot = sorted.find(c => c.type === 'Box' || c.type === 'Row');
    const padV = activeSlot ? Math.max(0, round(activeSlot.layout.boundingBox.y - bb.y) - bw) : 0;
    const padH = activeSlot ? Math.max(0, round(activeSlot.layout.boundingBox.x - bb.x) - bw) : 0;
    const activeIdx = sorted.indexOf(activeSlot);
    const symPadH = activeIdx === 0 ? padH : (activeIdx === n - 1 ? Math.max(0, round((bb.x + bb.width) - (activeSlot.layout.boundingBox.x + activeSlot.layout.boundingBox.width)) - bw) : 0);

    node.type = 'Grid';
    node.layout.height = { mode: 'fixed', value: bb.height };
    node.layout.padding = (padV > 0 || symPadH > 0) ? { top: padV, right: symPadH, bottom: padV, left: symPadH } : undefined;
    node.layout.rowGap = 0;
    node.layout.columnGap = 0;
    node.layout.alignItems = 'stretch';
    node.layout.grid = {
      templateColumns: Array.from({ length: n }, () => '1fr'),
      justifyItems: 'stretch'
    };
    node.children = sorted.map(ch => {
      if (ch.type === 'Box' || ch.type === 'Row') {
        ch.layout.width = { mode: 'fill' };
        ch.layout.height = { mode: 'fill' };
        delete ch.layout.minHeight;
        delete ch.layout.minWidth;
        delete ch.layout.maxWidth;
        return ch;
      }
      return makeVirtualContainer(`tab_slot_${virtualCounter++}`, 'Row', [ch], {
        width: { mode: 'fill' },
        height: { mode: 'fill' },
        justifyContent: 'center',
        alignItems: 'center'
      });
    });
    return true;
  }

  /** Stage 3: Recursive layout tree inference */
  function inferLayoutTree(node, isRoot = false) {
    if (!node.children || node.children.length === 0) {
      delete node.children;
      return node;
    }

    node.children = node.children.map(c => inferLayoutTree(c, false));
    const pBox = node.layout.boundingBox;
    const pBorderW = node.style?.border?.all?.width || 0;

    // 1. Single-child container (badge / pill / switch / button)
    if (node.children.length === 1) {
      const child = node.children[0];
      node.layout.padding = computePaddingInsets(pBox, node.children, pBorderW);
      if (tryRecognizeSwitch(node)) {
        node.layout.alignItems = 'center';
        node.layout.justifyContent = 'start';
        return node;
      }
      node.type = 'Row';
      node.layout.alignItems = 'center';
      node.layout.justifyContent = 'center';
      const leftGap = child.layout.boundingBox.x - pBox.x;
      const rightGap = (pBox.x + pBox.width) - (child.layout.boundingBox.x + child.layout.boundingBox.width);
      if (pBox.height > 56 || Math.abs(leftGap - rightGap) > 6) {
        node.layout.justifyContent = leftGap <= rightGap ? 'start' : 'end';
      }
      adaptPillOrButtonSizing(node);
      if (!checkFlowConservation(node, pBox, pBorderW, 4)) {
        return promoteToExactStack(node, node.children, pBox);
      }
      return node;
    }

    // Separate floating overlays before projection
    const { flow, overlays: rawOverlays } = separateFloatingOverlays(pBox, node.children);
    const scrollbarOverlays = rawOverlays.filter(o => o._absorbedScrollbarAxis);
    const overlays = rawOverlays.filter(o => !o._absorbedScrollbarAxis);
    if (scrollbarOverlays.length > 0) {
      node.layout.scrollDirection = scrollbarOverlays[0]._absorbedScrollbarAxis;
      node.meta = { ...(node.meta || {}), hasScrollbarIndicator: true };
    }
    const workChildren = flow;

    if (workChildren.length === 1) {
      node.type = 'Row';
      node.layout.padding = computePaddingInsets(pBox, workChildren, pBorderW);
      node.layout.alignItems = 'center';
      const only = workChildren[0];
      const leftGap = only.layout.boundingBox.x - pBox.x;
      const rightGap = (pBox.x + pBox.width) - (only.layout.boundingBox.x + only.layout.boundingBox.width);
      node.layout.justifyContent = Math.abs(leftGap - rightGap) <= 6 ? 'center' : (leftGap <= rightGap ? 'start' : 'end');
      if (overlays.length > 0) {
        node.layout.position = 'relative';
        node.children = assembleLayeredChildren(workChildren, overlays, pBox);
      }
      if (!checkFlowConservation(node, pBox, pBorderW, 4)) {
        return promoteToExactStack(node, [...workChildren, ...overlays], pBox);
      }
      return node;
    }

    // 2. Project along Y axis
    const byY = [...workChildren].sort((a, b) => a.layout.boundingBox.y - b.layout.boundingBox.y);
    const yBands = groupByProjection(byY, 'y', 'height');

    if (yBands.length > 1) {
      node.type = 'Column';
      node.layout.padding = computePaddingInsets(pBox, workChildren, pBorderW);

      const workUnion = unionBox(workChildren.map(c => c.layout.boundingBox));
      const contentLeft = workUnion.x;
      const contentRight = workUnion.x + workUnion.width;
      const colInnerW = Math.max(1, pBox.width - pBorderW * 2 - (node.layout.padding?.left || 0) - (node.layout.padding?.right || 0));

      const finalItems = [];
      let i = 0;
      while (i < yBands.length) {
        if (isGridEligibleBand(yBands[i], pBox)) {
          let j = i;
          while (j < yBands.length && isGridEligibleBand(yBands[j], pBox)) j++;
          const runSlice = yBands.slice(i, j);
          const gridNode = tryBuildGridBlock(runSlice, pBox);
          if (gridNode) {
            const consumedBandCount = gridNode._consumedBandCount || (j - i);
            delete gridNode._consumedBandCount;
            finalItems.push(gridNode);
            i = i + consumedBandCount;
            continue;
          }
        }

        const band = yBands[i];
        if (band.length === 1) {
          const single = band[0];
          const canFillInCol = single.type === 'Divider' || (
            node.layout.width?.mode !== 'hug' &&
            single.layout.responsive?.policy !== 'fixed' &&
            (single.type === 'Box' || single.type === 'Column' || single.type === 'Row' || single.type === 'Grid')
          );
          if (canFillInCol) {
            const threshold = single.type === 'Row' ? pBox.width * 0.85 : pBox.width * 0.78;
            if (single.layout.boundingBox.width >= threshold) {
              single.layout.width = { mode: 'fill' };
              if (single.type !== 'Divider' && single.type !== 'Grid' && single.layout.responsive?.policy !== 'proportional') {
                single.layout.height = { mode: 'hug' };
                single.layout.minHeight = { mode: 'fixed', value: single.layout.boundingBox.height };
              }
            }
          }
          finalItems.push(single);
        } else {
          const byBandX = [...band].sort((a, b) => a.layout.boundingBox.x - b.layout.boundingBox.x);
          const rawXGroups = groupByProjection(byBandX, 'x', 'width');
          const xGroups = [];
          for (const g of rawXGroups) {
            const prev = xGroups[xGroups.length - 1];
            if (prev && !prev.some(n => n.type === 'Divider') && !g.some(n => n.type === 'Divider') && (prev.length >= 2 || g.length >= 2)) {
              const prevBox = unionBox(prev.map(n => n.layout.boundingBox));
              const gBox = unionBox(g.map(n => n.layout.boundingBox));
              const hGap = gBox.x - (prevBox.x + prevBox.width);
              const hasSubRowOverlap = prev.some(pn => g.some(gn => {
                const pb = pn.layout.boundingBox;
                const gb = gn.layout.boundingBox;
                return Math.min(pb.y + pb.height, gb.y + gb.height) - Math.max(pb.y, gb.y) >= 4;
              }));
              if (hGap >= -2 && hGap <= 14 && hasSubRowOverlap) {
                prev.push(...g);
                continue;
              }
            }
            xGroups.push(g);
          }
          const rowItems = xGroups.map(g => {
            if (g.length === 1) return g[0];
            const col = inferLayoutTree(makeVirtualContainer(`col_${virtualCounter++}`, 'Box', g), false);
            col.layout.flexShrink = 1;
            col.layout.minWidth = { mode: 'fixed', value: 0 };
            return col;
          });
          const bandBox = unionBox(band.map(n => n.layout.boundingBox));
          const bDx = round(bandBox.x - contentLeft);
          const bDr = round(contentRight - (bandBox.x + bandBox.width));
          const hasVDiv = rowItems.some(it => it.type === 'Divider' && it.layout.boundingBox.height > it.layout.boundingBox.width);
          const bandInsetL = bDx > 3 ? bDx : 0;
          const bandInsetR = (hasVDiv && bDx > 3 && bDr > 3) ? Math.min(bDr, bDx) : 0;
          const bandAvailW = Math.max(bandBox.width, colInnerW - bandInsetL - bandInsetR);
          finalItems.push(buildRowFromNodes(rowItems, bandAvailW));
        }
        i++;
      }

      const hDividers = finalItems.filter(it => it.type === 'Divider' && it.layout.boundingBox.width >= pBox.width * 0.65);
      const minDividerLeft = hDividers.length
        ? Math.min(...hDividers.map(d => d.layout.boundingBox.x))
        : contentLeft;
      const maxDividerRight = hDividers.length
        ? Math.max(...hDividers.map(d => d.layout.boundingBox.x + d.layout.boundingBox.width))
        : null;
      const crossAlign = inferColumnCrossAlign(pBox, finalItems);
      if (crossAlign === 'start' || crossAlign === 'stretch') {
        for (const item of finalItems) {
          const dx = round(item.layout.boundingBox.x - contentLeft);
          const dr = round(contentRight - (item.layout.boundingBox.x + item.layout.boundingBox.width));
          if (item.layout.width?.mode !== 'fill') {
            if (dx > 3) {
              item.layout.margin = { ...(item.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 }), left: dx };
            }
          } else {
            if (dx > 3) {
              item.layout.margin = { ...(item.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 }), left: dx };
            }
            if (dr > 3) {
              let rInset = (item.type === 'Grid' || item._isEqualColRow) ? (dx > 3 ? Math.min(dr, dx) : 0) : dr;
              if (item._isEqualColRow && maxDividerRight !== null &&
                  (item.layout.boundingBox.x + item.layout.boundingBox.width) <= maxDividerRight + 2) {
                const divDx = Math.max(0, round(item.layout.boundingBox.x - minDividerLeft));
                const symRight = maxDividerRight - divDx;
                rInset = Math.max(0, Math.min(dr, round(contentRight - symRight)));
              }
              if (rInset > 3) {
                item.layout.margin = { ...(item.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 }), right: rInset };
              }
            }
          }
          if (item.type === 'Row' && item.layout.justifyContent === 'space-between' && !(item.layout.padding?.right > 0) && item.children?.length >= 2) {
            const lastChild = item.children[item.children.length - 1];
            const itemRight = lastChild.layout.boundingBox.x + lastChild.layout.boundingBox.width;
            const itemRightLimit = item.layout.width?.mode === 'fill' ? contentRight - (item.layout.margin?.right || 0) : contentRight;
            const drChild = round(itemRightLimit - itemRight);
            if (drChild > 3 && drChild <= 32) {
              lastChild.layout.margin = { ...(lastChild.layout.margin || { top: 0, right: 0, bottom: 0, left: 0 }), right: drChild };
            }
          }
        }
      }

      node.layout.gap = applyHeterogeneousSpacing(finalItems, 'y');
      node.layout.alignItems = crossAlign;

      if (overlays.length > 0) {
        node.layout.position = 'relative';
      }
      node.children = assembleLayeredChildren(finalItems, overlays, pBox);

      const flowOverflowsBottom = (workUnion.y + workUnion.height) > (pBox.y + pBox.height + 8);
      if (flowOverflowsBottom && (node.layout.clipsContent || isRoot || /scroll|list|feed/i.test(node.name || ''))) {
        node.type = 'Scroll';
        node.layout.scrollDirection = 'vertical';
        node.layout.clipsContent = true;
        node.layout.height = { mode: 'fixed', value: pBox.height };
        delete node.layout.minHeight;
        return node;
      }

      const hasTextDescendant = finalItems.some(it => it.type === 'Text' || (it.children && it.children.some(c => c.type === 'Text')));
      if (!isRoot && !node.layout.clipsContent && (pBox.width >= 200 || hasTextDescendant) && node.layout.responsive?.policy !== 'proportional') {
        node.layout.height = { mode: 'hug' };
        node.layout.minHeight = { mode: 'fixed', value: pBox.height };
      }
      if (!checkFlowConservation(node, pBox, pBorderW, 4)) {
        return promoteToExactStack(node, [...workChildren, ...overlays], pBox);
      }
      return node;
    }

    // 3. Single Y band -> check Segmented Bar first, then project along X axis (Row)
    if (tryRecognizeSegmentedBar(node, pBorderW)) {
      return node;
    }

    const byX = [...workChildren].sort((a, b) => a.layout.boundingBox.x - b.layout.boundingBox.x);
    const xBands = groupByProjection(byX, 'x', 'width');

    if (xBands.length > 1) {
      const rowNodes = xBands.map(band =>
        band.length === 1 ? band[0] : inferLayoutTree(makeVirtualContainer(`col_${virtualCounter++}`, 'Box', band), false)
      );
      let rowBuilt = buildRowFromNodes(rowNodes, pBox.width, true);
      const pad = computePaddingInsets(pBox, workChildren, pBorderW);

      // Compile-time 1:1 coordinate conservation check for Row layout
      const bw = Math.max(0, round(pBorderW));
      const padL = pad?.left || 0;
      const padR = pad?.right || 0;
      let simDrifted = false;
      if (rowBuilt.layout.justifyContent === 'space-between' && rowBuilt.children.length === 2) {
        const [c0, c1] = rowBuilt.children;
        const pred0X = pBox.x + bw + padL + (c0.layout.margin?.left || 0);
        const pred1X = pBox.x + pBox.width - bw - padR - (c1.layout.margin?.right || 0) - c1.layout.boundingBox.width;
        if (Math.abs(pred0X - c0.layout.boundingBox.x) > 3 || Math.abs(pred1X - c1.layout.boundingBox.x) > 3) {
          simDrifted = true;
        }
      }
      if (simDrifted) {
        // Clear any leftover margins from the rejected split and rebuild as flat heterogeneous Row
        const cleanNodes = xBands.map(band => {
          if (band.length === 1) {
            if (band[0].layout.margin) { delete band[0].layout.margin.left; delete band[0].layout.margin.right; }
            return band[0];
          }
          return inferLayoutTree(makeVirtualContainer(`col_${virtualCounter++}`, 'Box', band), false);
        });
        rowBuilt = buildRowFromNodes(cleanNodes, 0, false);
      }

      if (rowBuilt.layout.justifyContent !== 'space-between' && rowBuilt.children.length >= 3) {
        for (const ch of rowBuilt.children) {
          if (ch.type === 'Column' && ch.layout.width?.mode === 'hug' && ch.layout.boundingBox.width <= 160) {
            ch.layout.minWidth = { mode: 'fixed', value: ch.layout.boundingBox.width };
          }
        }
      }

      node.type = 'Row';
      if (rowBuilt.layout.alignItems === 'center' && pad && Math.abs((pad.top || 0) - (pad.bottom || 0)) <= 10) {
        const symV = Math.min(pad.top || 0, pad.bottom || 0);
        pad.top = symV;
        pad.bottom = symV;
      }
      node.layout.padding = pad;
      node.layout.alignItems = rowBuilt.layout.alignItems;
      // For styled 2-child containers (e.g. [value ... unit] input boxes), prefer space-between
      // over a huge rigid pixel gap so wider text values never get crushed into ellipsis.
      const leftChild = rowBuilt.children[0];
      const leftEdgeGap = leftChild ? (leftChild.layout.boundingBox.x - pBox.x) : 0;
      const rightChild = rowBuilt.children[1];
      const rightEdgeGap = rightChild ? ((pBox.x + pBox.width) - (rightChild.layout.boundingBox.x + rightChild.layout.boundingBox.width)) : Infinity;
      const isStyledTwoEndRow =
        rowBuilt.children.length === 2 &&
        !rowBuilt.layout.justifyContent &&
        (rowBuilt.layout.gap || 0) >= 24 &&
        rightEdgeGap <= Math.max(36, leftEdgeGap * 2.2) &&
        rightEdgeGap <= Math.max(36, pBox.width * 0.22) &&
        Boolean(node.style?.fills?.length || node.style?.border);
      if (isStyledTwoEndRow) {
        node.layout.justifyContent = 'space-between';
        node.layout.gap = 8;
        const actualRightPad = Math.max(0, round(rightEdgeGap - pBorderW));
        if (node.layout.padding && actualRightPad > (node.layout.padding.right || 0)) {
          node.layout.padding.right = actualRightPad;
        }
        for (const ch of rowBuilt.children) {
          if (ch.type === 'Text') {
            ch.layout.flexShrink = 0;
            delete ch.layout.minWidth;
          }
        }
      } else {
        if (rowBuilt.layout.justifyContent) node.layout.justifyContent = rowBuilt.layout.justifyContent;
        if (rowBuilt.layout.gap !== undefined) node.layout.gap = rowBuilt.layout.gap;
      }
      if (!isRoot) node.layout.maxWidth = { mode: 'percent', value: 100 };

      if (overlays.length > 0) node.layout.position = 'relative';
      node.children = assembleLayeredChildren(rowBuilt.children, overlays, pBox);

      const flowUnionX = unionBox(workChildren.map(c => c.layout.boundingBox));
      const flowOverflowsRight = (flowUnionX.x + flowUnionX.width) > (pBox.x + pBox.width + 8);
      if (flowOverflowsRight && (node.layout.clipsContent || /scroll|carousel|horizontal/i.test(node.name || ''))) {
        node.type = 'Scroll';
        node.layout.scrollDirection = 'horizontal';
        node.layout.clipsContent = true;
        node.layout.width = { mode: 'fixed', value: pBox.width };
        delete node.layout.justifyContent;
        return node;
      }

      adaptPillOrButtonSizing(node);
      if (!checkFlowConservation(node, pBox, pBorderW, 4)) {
        return promoteToExactStack(node, [...workChildren, ...overlays], pBox);
      }
      return node;
    }

    // 4. Both X and Y overlap -> Stack (explicit fixed bounds so absolute children never collapse Stack to 0x0)
    node.type = 'Stack';
    node.layout.width = { mode: 'fixed', value: pBox.width };
    node.layout.height = { mode: 'fixed', value: pBox.height };
    node.layout.position = 'relative';
    node.children.sort((a, b) => (a._paintOrder || 0) - (b._paintOrder || 0));
    node.children.forEach((child, idx) => {
      child.layout.position = 'absolute';
      child.layout.inset = {
        top: round(child.layout.boundingBox.y - pBox.y),
        left: round(child.layout.boundingBox.x - pBox.x)
      };
      child.layout.zIndex = idx + 1;
    });

    return node;
  }

  /** Stage 4: Complexity guard + explicit text overflowPolicy */
  function postProcessIR(node, parentType = null) {
    delete node._clipBox;
    delete node._paintOrder;
    delete node._isUnderlay;
    delete node._isEqualColRow;
    delete node._isVirtual;
    const fillsCount = (node.style && node.style.fills) ? node.style.fills.length : 0;
    const hasUnparsed = Boolean(node.meta.unparsedEffects && node.meta.unparsedEffects.length > 0);
    const hasBlend = Boolean(node.style && node.style.mixBlendMode && node.style.mixBlendMode !== 'normal');

    if (hasUnparsed || (fillsCount >= 3 && hasBlend)) {
      node.meta.renderMode = (node.children && node.children.length > 0) ? 'rasterize_bg' : (node.type !== 'Text' ? 'rasterize_full' : 'native');
    }

    if (node.type === 'Text' && node.text?.style) {
      if (node.meta?.needsOcr && node.text?.fallbackGlyphAssetId) {
        // Keep exact glyph bounds until hydrated
      } else {
        const isRowChild = parentType === 'Row';
        const isShortTitle = (node.text.content || '').length <= 24 && !node.text.content.includes('\n');
        if (isRowChild && isShortTitle) {
          node.text.overflowPolicy = node.text.overflowPolicy || { mode: 'ellipsis', maxLines: 1 };
          node.text.style.maxLines = node.text.style.maxLines || 1;
          node.text.style.textOverflow = node.text.style.textOverflow || 'ellipsis';
        } else {
          node.text.overflowPolicy = node.text.overflowPolicy || { mode: 'wrap', maxLines: 0 };
          node.text.style.whiteSpace = node.text.style.whiteSpace || 'normal';
          node.text.style.wordBreak = node.text.style.wordBreak || 'break-word';
        }
      }
    }

    if (node.children) {
      node.children.forEach(c => postProcessIR(c, node.type));
    }
  }

  /** Extract deduplicated Design Tokens from finalized IR2 tree */
  function extractDesignTokens(root) {
    const colorMap = new Map();
    const typoMap = new Map();
    const radiiSet = new Set();
    const shadowMap = new Map();

    function addColor(val) {
      if (!val) return;
      colorMap.set(val, (colorMap.get(val) || 0) + 1);
    }

    function walk(node) {
      if (node.style) {
        for (const f of node.style.fills || []) {
          if (f.type === 'solid') addColor(f.color?.value);
          if (f.stops) f.stops.forEach(s => addColor(s.color?.value));
        }
        if (node.style.border?.all?.paint?.type === 'solid') {
          addColor(node.style.border.all.paint.color?.value);
        }
        if (node.style.borderRadius) {
          const r = node.style.borderRadius.topLeft;
          if (r > 0 && r < 9999) radiiSet.add(r);
        }
        for (const sh of node.style.shadows || []) {
          const key = `${sh.type}:${sh.x}:${sh.y}:${sh.blur}:${sh.color?.value}`;
          if (!shadowMap.has(key)) shadowMap.set(key, sh);
        }
      }
      if (node.type === 'Text' && node.text?.style) {
        const ts = node.text.style;
        if (ts.fill?.type === 'solid') addColor(ts.fill.color?.value);
        const tk = `${ts.fontSize || 14}:${ts.fontWeight || 400}:${ts.lineHeight?.value || 'auto'}`;
        if (!typoMap.has(tk)) {
          typoMap.set(tk, {
            id: `text_${typoMap.size + 1}`,
            fontSize: ts.fontSize || 14,
            fontWeight: ts.fontWeight || 400,
            ...(ts.lineHeight ? { lineHeight: ts.lineHeight } : {})
          });
        }
      }
      if (node.children) node.children.forEach(walk);
    }

    walk(root);

    let colorIdx = 1;
    const colors = Array.from(colorMap.entries()).map(([value, usageCount]) => ({
      id: `color_${colorIdx++}`,
      value,
      usageCount
    }));

    const radii = Array.from(radiiSet).sort((a, b) => a - b).map((value, idx) => ({
      id: `radius_${idx + 1}`,
      value
    }));

    const shadows = Array.from(shadowMap.values()).map((value, idx) => ({
      id: `shadow_${idx + 1}`,
      ...value
    }));

    return {
      colors,
      typography: Array.from(typoMap.values()),
      radii,
      shadows
    };
  }

  /** Detect interactive states (Switch, Collapsible) & transitions */
  function extractInteractiveStatesAndTransitions(root) {
    const states = [];
    const transitions = [];

    function walk(node, parent) {
      if (node.type === 'Switch' && node.meta?.interactive) {
        const stateId = `${node.id}_toggled`;
        const thumb = node.children?.[0];
        const trackW = node.layout.boundingBox.width || 44;
        const thumbW = thumb?.layout?.boundingBox?.width || 18;
        const shiftX = Math.max(12, round(trackW - thumbW - 6));
        const patches = [
          {
            targetId: node.id,
            style: { fills: [{ type: 'solid', color: { value: '#374151' } }] }
          }
        ];
        if (thumb) {
          patches.push({
            targetId: thumb.id,
            style: { transform: { translate: { x: node.meta.interactive.defaultChecked ? -shiftX : shiftX, y: 0 } } }
          });
        }
        states.push({
          id: stateId,
          kind: 'switch',
          name: `切换开关 (${node.name || node.id})`,
          triggerNodeId: node.id,
          stateKey: node.meta.interactive.stateKey || node.id,
          defaultActive: false,
          patches
        });
        transitions.push({
          stateId,
          trigger: 'click',
          property: 'backgroundColor,transform',
          durationMs: 200,
          easing: 'ease-in-out'
        });
      }

      // Collapsible detection: a Row/Box trigger with chevron/trigger name followed by a section/details Box
      if (parent && Array.isArray(parent.children)) {
        const idx = parent.children.indexOf(node);
        const nextSib = idx >= 0 && idx + 1 < parent.children.length ? parent.children[idx + 1] : null;
        const isTrigger = /trigger|collapse|expand|accordion/i.test(node.name || node.meta?.groupId || '') ||
          (node.children && node.children.some(c => /chevron|arrow|trigger/i.test(c.name || c.meta?.groupId || '')));
        const isBody = nextSib && (nextSib.type === 'Box' || nextSib.type === 'Column') &&
          (/detail|section|body|content|collapse/i.test(nextSib.name || '') || (nextSib.children && nextSib.children.length >= 2));

        if (isTrigger && isBody && !states.some(s => s.triggerNodeId === node.id)) {
          const chevron = node.children?.find(c => /chevron|arrow/i.test(c.name || c.meta?.groupId || ''));
          const stateId = `${nextSib.id}_collapsed`;
          node.meta.interactive = { kind: 'collapsible_trigger', targetId: nextSib.id, stateKey: stateId };
          const patches = [
            { targetId: nextSib.id, visible: false }
          ];
          if (chevron) {
            patches.push({ targetId: chevron.id, style: { transform: { rotate: { z: -90 } } } });
          }
          states.push({
            id: stateId,
            kind: 'collapsible',
            name: `折叠/展开 (${nextSib.name || nextSib.id})`,
            triggerNodeId: node.id,
            targetNodeId: nextSib.id,
            stateKey: stateId,
            defaultActive: false,
            patches
          });
          transitions.push({
            stateId,
            trigger: 'click',
            property: 'height,opacity,transform',
            durationMs: 220,
            easing: 'ease-in-out'
          });
        }
      }

      if (node.children) node.children.forEach(c => walk(c, node));
    }

    walk(root, null);
    return { states, transitions };
  }

  /** Build complete IR2 v2.2 document */
  function buildIR2Document(l1Scene, metaOverrides = {}) {
    virtualCounter = 1;
    const flatIRNodes = l1Scene.flatNodes.map(toInitialIRNode);
    const nested = buildContainmentTree(l1Scene.viewport, flatIRNodes, l1Scene.rootBackground || null);
    const root = inferLayoutTree(nested, true);
    postProcessIR(root, null);

    let normResult = { baseUnit: 4, diagnostics: [] };
    if (LayoutNormalizer && metaOverrides.normalizeLayout !== false) {
      normResult = LayoutNormalizer.normalizeContainerBudgets(root, {
        snapToGrid: metaOverrides.snapToGrid !== false
      });
    }

    const repeaters = LayoutNormalizer ? LayoutNormalizer.foldRepeatedSubtrees(root) : [];
    const tokens = extractDesignTokens(root);
    const { states, transitions } = extractInteractiveStatesAndTransitions(root);

    // Unlock minHeight on ancestors of collapsible targets so collapsing actually shrinks height
    const collapsibleTargets = new Set(states.filter(s => s.kind === 'collapsible' && s.targetNodeId).map(s => s.targetNodeId));
    if (collapsibleTargets.size > 0) {
      function unlockMinHeightIfContainsCollapsible(node) {
        if (!node.children || node.children.length === 0) return false;
        let hasTarget = false;
        for (const ch of node.children) {
          if (collapsibleTargets.has(ch.id) || unlockMinHeightIfContainsCollapsible(ch)) {
            hasTarget = true;
          }
        }
        if (hasTarget && node.layout) {
          delete node.layout.minHeight;
        }
        return hasTarget;
      }
      unlockMinHeightIfContainsCollapsible(root);
    }

    const irDoc = {
      schemaVersion: '2.2.0',
      meta: {
        sourcePlatform: metaOverrides.sourcePlatform || 'svg',
        exportedAt: new Date().toISOString(),
        viewport: {
          width: l1Scene.viewport.width,
          height: l1Scene.viewport.height,
          devicePixelRatio: 2
        },
        baseUnit: 'px',
        designBaseUnitPx: normResult.baseUnit,
        budgetDiagnostics: normResult.diagnostics,
        repeaters
      },
      tokens,
      assets: l1Scene.assets,
      root,
      states,
      transitions
    };

    if (LayoutNormalizer) {
      irDoc.componentContract = LayoutNormalizer.annotateComponentContracts(irDoc, metaOverrides);
    }

    return irDoc;
  }

  return {
    buildIR2Document,
    extractDesignTokens,
    extractInteractiveStatesAndTransitions
  };
});
