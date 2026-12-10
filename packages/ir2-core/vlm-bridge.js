(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const utils = isNode ? require('./utils') : root.IR2.Utils;
  const api = factory(utils);
  if (isNode) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.VlmBridge = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function (Utils) {
  const { deepClone, round } = Utils;

  const KV_REGEX = /^([^:：]{1,12}[：:])\s*(.*)$/;

  function computeTightTruthViewBox(rawSvg, flatNodes = [], viewport = { width: 0, height: 0 }, options = {}) {
    const stripArtboardBg = Boolean(options.stripArtboardBg);
    const tightCrop = Boolean(options.tightCrop);
    let processedSvg = String(rawSvg || '');

    if (stripArtboardBg) {
      processedSvg = processedSvg.replace(/(<svg\b[^>]*\sstyle\s*=\s*["'][^"']*?)background(?:-color)?\s*:[^;"']+;?/gi, '$1');
      const fullBgRectRe = /<rect\b([^>]*)\/?>/i;
      const m = processedSvg.match(fullBgRectRe);
      if (m && flatNodes.length > 1) {
        const attrs = m[1];
        const wM = attrs.match(/\bwidth\s*=\s*["']([^"']+)["']/i);
        const hM = attrs.match(/\bheight\s*=\s*["']([^"']+)["']/i);
        const fillM = attrs.match(/\bfill\s*=\s*["']([^"']+)["']/i);
        const rw = wM ? (wM[1].endsWith('%') ? viewport.width : parseFloat(wM[1])) : 0;
        const rh = hM ? (hM[1].endsWith('%') ? viewport.height : parseFloat(hM[1])) : 0;
        const fillStr = (fillM ? fillM[1] : '').trim().toLowerCase();
        const isArtboardWhite = !fillStr || fillStr === '#fff' || fillStr === '#ffffff' || fillStr === 'white' || fillStr === 'rgb(255,255,255)';
        const isFullViewport = rw >= (viewport.width || 1) * 0.98 && rh >= (viewport.height || 1) * 0.98;
        const hasInnerContainer = flatNodes.some(n => n.type === 'Box' && n.boundingBox && (n.boundingBox.width < rw * 0.98 || n.boundingBox.height < rh * 0.98));
        if (isFullViewport && isArtboardWhite && hasInnerContainer) {
          processedSvg = processedSvg.replace(m[0], '');
        }
      }
    }

    let cropBox = { x: 0, y: 0, width: viewport.width || 1, height: viewport.height || 1 };
    if (tightCrop && Array.isArray(flatNodes) && flatNodes.length > 0) {
      const contentNodes = flatNodes.filter(n => {
        if (!n.boundingBox || n.isDecoration || n.meta?.isDecoration) return false;
        if (stripArtboardBg && n.type === 'Box' && n.boundingBox.width >= (viewport.width || 1) * 0.98 && n.boundingBox.height >= (viewport.height || 1) * 0.98) {
          const c = (n.style?.fills?.[0]?.color?.value || '').toLowerCase();
          if (c === '#ffffff' || c === '#fff' || c === 'white') return false;
        }
        return n.boundingBox.width > 0 && n.boundingBox.height > 0;
      });
      const mainCard = contentNodes.find(n =>
        n.type === 'Box' &&
        n.style?.fills?.length > 0 &&
        n.boundingBox.width >= (viewport.width || 1) * 0.45 &&
        n.boundingBox.height >= (viewport.height || 1) * 0.45 &&
        (n.boundingBox.width < (viewport.width || 1) * 0.98 || n.boundingBox.height < (viewport.height || 1) * 0.98)
      );
      if (mainCard) {
        const b = mainCard.boundingBox;
        cropBox = {
          x: Math.max(0, Math.floor(b.x)),
          y: Math.max(0, Math.floor(b.y)),
          width: Math.max(1, Math.ceil(b.width)),
          height: Math.max(1, Math.ceil(b.height))
        };
      } else if (contentNodes.length > 0) {
        const minX = Math.max(0, Math.floor(Math.min(...contentNodes.map(n => n.boundingBox.x))) - 2);
        const minY = Math.max(0, Math.floor(Math.min(...contentNodes.map(n => n.boundingBox.y))) - 2);
        const maxX = Math.min(viewport.width || 9999, Math.ceil(Math.max(...contentNodes.map(n => n.boundingBox.x + n.boundingBox.width))) + 2);
        const maxY = Math.min(viewport.height || 9999, Math.ceil(Math.max(...contentNodes.map(n => n.boundingBox.y + n.boundingBox.height))) + 2);
        if (maxX > minX && maxY > minY) {
          cropBox = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
        }
      }
    }

    return { svg: processedSvg, cropBox };
  }

  function exportPng(rawSvg, flatNodes, viewport, { annotated = true, allNodes = false, filename = 'annotated-for-ocr.png', download = true, stripArtboardBg = !annotated, tightCrop = !annotated } = {}) {
    let labelsSvg = '';
    if (annotated) {
      const targets = allNodes
        ? flatNodes.filter(n => n.type === 'Text' || n.type === 'Vector' || n.type === 'Image' || n.type === 'Canvas')
        : flatNodes.filter(n => n.type === 'Text' && n.needsOcr);
      labelsSvg = targets.map(n => {
        const b = n.boundingBox;
        const color = n.type === 'Text' ? '#ff4d4f' : (n.type === 'Canvas' ? '#d97706' : '#16a34a');
        const tagW = n.id.length * 6.5 + 6;
        const tagY = Math.max(0, b.y - 12);
        return `
          <rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="none" stroke="${color}" stroke-width="1"/>
          <rect x="${b.x}" y="${tagY}" width="${tagW}" height="12" fill="${color}"/>
          <text x="${b.x + 3}" y="${tagY + 9}" font-size="9" font-family="monospace" fill="#ffffff">${n.id}</text>
        `;
      }).join('');
    }

    const cleanSvg = rawSvg
      .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '');

    const { svg: preparedSvg, cropBox } = computeTightTruthViewBox(cleanSvg, flatNodes, viewport, {
      stripArtboardBg,
      tightCrop
    });

    const finalSvg = annotated ? preparedSvg.replace(/<\/svg>\s*$/i, labelsSvg + '</svg>') : preparedSvg;
    const blob = new Blob([finalSvg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);

    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const scale = 2;
        const canvas = document.createElement('canvas');
        canvas.width = cropBox.width * scale;
        canvas.height = cropBox.height * scale;
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.drawImage(img, -cropBox.x, -cropBox.y);
        URL.revokeObjectURL(url);

        const dataUrl = canvas.toDataURL('image/png');
        if (download) {
          const a = document.createElement('a');
          a.href = dataUrl;
          a.download = filename;
          a.click();
        }
        resolve(dataUrl);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  function buildCompactManifest(irDoc) {
    const items = [];
    function walk(node) {
      if (
        node.type === 'Text' ||
        node.type === 'Vector' ||
        node.type === 'Image' ||
        node.type === 'Switch' ||
        node.style?.fills ||
        node.style?.backdropFilters
      ) {
        items.push({
          id: node.id,
          name: node.name,
          type: node.type,
          bbox: node.layout.boundingBox,
          responsive: node.layout.responsive,
          needsOcr: Boolean(node.meta?.needsOcr),
          currentText: node.type === 'Text' ? node.text?.content : undefined,
          overflowPolicy: node.type === 'Text' ? node.text?.overflowPolicy : undefined,
          dataBinding: node.meta?.dataBinding,
          interactive: node.meta?.interactive,
          effects: {
            hasGradient: Boolean(node.style?.fills?.some(f => f.type.includes('Gradient'))),
            hasBlur: Boolean(node.style?.backdropFilters?.length),
            hasShadow: Boolean(node.style?.shadows?.length),
            hasBorder: Boolean(node.style?.border)
          }
        });
      }
      if (node.children) node.children.forEach(walk);
    }
    walk(irDoc.root);
    return {
      schemaVersion: irDoc.schemaVersion,
      viewport: irDoc.meta.viewport,
      pendingOcrIds: items.filter(i => i.needsOcr).map(i => i.id),
      states: (irDoc.states || []).map(s => ({ id: s.id, kind: s.kind, triggerNodeId: s.triggerNodeId })),
      elements: items
    };
  }

  function buildVlmPrompt(irDoc) {
    const manifest = buildCompactManifest(irDoc);
    return [
      '请结合我上传的「纯净原图 PNG」与「带红框编号图 PNG」，精准识别以下编号对应的真实文本、排版策略与交互语义。',
      '要求：',
      '1. 仅输出合法 JSON，不要附带任何解释。',
      '2. 普通文本输出 "T1": "文字"；若需要补充字号/字重/溢出策略/组件语义，可输出对象：',
      '   "T1": {"content": "友联6", "fontWeight": 600, "fontSize": 20, "role": "dynamic_value", "semanticRole": "title", "overflowPolicy": {"mode": "ellipsis", "maxLines": 1}}',
      '   role 可选值：static_label / dynamic_value / kv_pair',
      '   overflowPolicy.mode 可选值：ellipsis / wrap / shrink',
      '   interactiveState 可选示例：{"kind": "switch" | "collapsible" | "button", "stateKey": "..."}',
      `3. 待识别编号列表：${JSON.stringify(manifest.pendingOcrIds)}`
    ].join('\n');
  }

  function applyVlmPatch(irDoc, patchObj) {
    const nextDoc = deepClone(irDoc);
    const textMap = patchObj.texts && typeof patchObj.texts === 'object' ? patchObj.texts : patchObj;
    let updatedCount = 0;

    function walk(node) {
      if (Object.prototype.hasOwnProperty.call(textMap, node.id)) {
        const entry = textMap[node.id];
        if (node.type === 'Text') {
          const newText = typeof entry === 'string' ? entry : entry?.content;
          if (typeof newText === 'string' && newText.trim().length > 0) {
            node.text.content = newText;
            const rawConf = typeof entry === 'object' && Number.isFinite(entry.confidence) ? entry.confidence : 0.92;
            node.text.ocrConfidence = Math.max(0, Math.min(1, rawConf));
            node.meta = {
              ...(node.meta || {}),
              provenance: typeof entry === 'object' && entry.source ? entry.source : 'ocr_or_vlm_patch'
            };

            if (/^[\d:.,°%\s+-]+$/.test(newText.trim())) {
              node.text.style.fontVariantNumeric = 'tabular-nums';
            }
            if (typeof entry === 'object') {
              if (Number.isFinite(entry.fontWeight) && entry.fontWeight >= 100 && entry.fontWeight <= 900) {
                node.text.style.fontWeight = Math.round(entry.fontWeight / 100) * 100;
              }
              if (Number.isFinite(entry.fontSize) && entry.fontSize >= 8 && entry.fontSize <= 140) {
                node.text.style.fontSize = entry.fontSize;
              }
              if (entry.lineHeight && Number.isFinite(entry.lineHeight.value) && entry.lineHeight.value > 0) {
                node.text.style.lineHeight = entry.lineHeight;
              }
              if (entry.overflowPolicy) {
                node.text.overflowPolicy = entry.overflowPolicy;
                if (entry.overflowPolicy.mode === 'ellipsis') {
                  node.text.style.maxLines = entry.overflowPolicy.maxLines || 1;
                  node.text.style.textOverflow = 'ellipsis';
                } else {
                  delete node.text.style.maxLines;
                  delete node.text.style.textOverflow;
                  node.text.style.whiteSpace = 'normal';
                }
              }
            }

            const kvMatch = newText.match(KV_REGEX);
            if (kvMatch) {
              node.meta.dataBinding = {
                role: kvMatch[2] ? 'kv_pair' : 'static_label',
                staticLabel: kvMatch[1],
                dynamicSample: kvMatch[2] || ''
              };
            } else if (typeof entry === 'object' && entry.role) {
              node.meta.dataBinding = { role: entry.role };
            }

            delete node.meta.needsOcr;
            node.meta.ocrHydrated = true;
            delete node.text.fallbackGlyphAssetId;
            const origH = node.layout.boundingBox?.height || 0;
            const fsNow = node.text.style.fontSize || 14;
            const isSingleLineGlyph = !newText.includes('\n') && (origH <= 0 || origH <= fsNow * 1.85);
            const hasExplicitLh = typeof entry === 'object' && entry.lineHeight;
            if (!hasExplicitLh && origH > 0 && isSingleLineGlyph) {
              node.text.style.lineHeight = { value: round(Math.max(origH, origH + 1), 1), unit: 'px' };
            }
            if (!node.text.overflowPolicy && isSingleLineGlyph && newText.length <= 24) {
              if (node.layout?.position === 'absolute') {
                node.text.overflowPolicy = { mode: 'nowrap', maxLines: 1 };
                node.text.style.whiteSpace = 'nowrap';
              } else {
                node.text.overflowPolicy = { mode: 'ellipsis', maxLines: 1 };
                node.text.style.maxLines = 1;
                node.text.style.textOverflow = 'ellipsis';
              }
            }
            node.layout.width = { mode: 'hug' };
            node.layout.height = { mode: 'hug' };
            updatedCount++;
          }
        }
        if (typeof entry === 'object') {
          if (entry.semanticRole) node.meta.semanticRole = entry.semanticRole;
          if (entry.interactiveState) node.meta.interactive = entry.interactiveState;
        }
      }
      if (node.children) node.children.forEach(walk);
    }

    walk(nextDoc.root);
    return { doc: nextDoc, updatedCount };
  }

  function transformKeyValueFields(irDoc, kvMode = 'none') {
    const nextDoc = deepClone(irDoc);
    if (kvMode === 'none') return nextDoc;

    function transformNode(node) {
      if (node.type === 'Text' && node.text?.content) {
        const m = node.text.content.match(KV_REGEX);
        if (m) {
          const labelPart = m[1];
          const valuePart = m[2] || '';

          if (kvMode === 'spans') {
            node.text.spans = [
              {
                content: labelPart,
                role: 'static_label',
                styleOverride: { fill: { type: 'solid', color: { value: 'rgba(255, 255, 255, 0.72)' } } }
              },
              ...(valuePart ? [{
                content: valuePart,
                role: 'dynamic_value',
                styleOverride: {
                  fontWeight: 500,
                  fontVariantNumeric: /[\d]/.test(valuePart) ? 'tabular-nums' : 'normal'
                }
              }] : [])
            ];
            return node;
          }

          const baseStyle = deepClone(node.text.style);
          const isLabelRight = kvMode === 'row-label-right';
          const isBetween = kvMode === 'row-between';

          const labelNode = {
            id: `${node.id}_label`,
            type: 'Text',
            layout: {
              boundingBox: node.layout.boundingBox,
              width: isLabelRight ? { mode: 'fixed', value: 56 } : { mode: 'hug' },
              height: { mode: 'hug' },
              flexShrink: 0,
              responsive: { policy: 'fixed' }
            },
            text: {
              content: labelPart,
              overflowPolicy: { mode: 'ellipsis', maxLines: 1 },
              style: {
                ...baseStyle,
                textAlign: isLabelRight ? 'right' : 'left',
                fill: { type: 'solid', color: { value: 'rgba(255, 255, 255, 0.75)' } }
              }
            },
            meta: {
              renderMode: 'native',
              dataBinding: { role: 'static_label' }
            }
          };

          const valueNode = {
            id: `${node.id}_value`,
            type: 'Text',
            layout: {
              boundingBox: node.layout.boundingBox,
              width: isBetween ? { mode: 'hug' } : { mode: 'fill', weight: 1 },
              height: { mode: 'hug' },
              flexGrow: isBetween ? 0 : 1,
              flexShrink: 1,
              minWidth: { mode: 'fixed', value: 0 },
              responsive: { policy: 'fluid' }
            },
            text: {
              content: valuePart || '--',
              overflowPolicy: { mode: 'wrap', maxLines: 0 },
              style: {
                ...baseStyle,
                fontWeight: 500,
                textAlign: isBetween ? 'right' : 'left',
                fontVariantNumeric: /[\d]/.test(valuePart) ? 'tabular-nums' : 'normal',
                whiteSpace: 'normal',
                wordBreak: 'break-word'
              }
            },
            meta: {
              renderMode: 'native',
              dataBinding: { role: 'dynamic_value', placeholder: !valuePart }
            }
          };

          return {
            id: `${node.id}_kv`,
            name: `KV字段:${labelPart}`,
            type: 'Row',
            layout: {
              boundingBox: node.layout.boundingBox,
              width: { mode: 'fill' },
              height: { mode: 'hug' },
              alignItems: 'start',
              justifyContent: isBetween ? 'space-between' : 'start',
              gap: isLabelRight ? 6 : 4,
              responsive: { policy: 'fluid' }
            },
            meta: {
              renderMode: 'native',
              semanticRole: 'kv_field',
              dataBinding: { role: 'kv_pair', staticLabel: labelPart, dynamicSample: valuePart }
            },
            children: [labelNode, valueNode]
          };
        }
      }

      if (Array.isArray(node.children)) {
        node.children = node.children.map(transformNode);
      }
      return node;
    }

    nextDoc.root = transformNode(nextDoc.root);
    return nextDoc;
  }

  /**
   * Generic stress test mutator across ANY SVG:
   * mode: 'normal' | 'empty' | 'long' | 'unbroken'
   */
  function applyStressTestTexts(irDoc, mode = 'long') {
    const nextDoc = deepClone(irDoc);
    if (!mode || mode === 'normal') return nextDoc;

    function mutateText(node, orig) {
      const text = orig || '';
      const kv = text.match(KV_REGEX);

      if (mode === 'empty') {
        if (kv) return `${kv[1]} --`;
        if (node.meta?.dataBinding?.role === 'dynamic_value' || /^[\d.\s]+/.test(text)) return '--';
        return text;
      }

      if (mode === 'unbroken') {
        if (kv) return `${kv[1]}LONG_TOKEN_1234567890_ABCDEFGHIJKLMNOPQRSTUVWXYZ_99999`;
        if (/^[\d.,:°\s+-]+/.test(text)) return '41246818000998877665544332211';
        return `${text.replace(/\s+/g, '')}_UNBROKEN_STRESS_TEST_STRING_001122334455`;
      }

      // mode === 'long'
      if (kv) {
        const val = kv[2] || '示例值';
        return `${kv[1]}${val}（超长自适应扩展测试文本与单位补充说明）`;
      }
      if (/^[\d.]+(\s*[a-zA-Z°%]+)?$/.test(text.trim())) {
        return `${text.trim()} (Max +999.99%)`;
      }
      if (text.length <= 4) {
        return `${text}（超长标签状态自适应校验）`;
      }
      return `${text} —— 超长文本抗压测试与多端自动折行截断验证场景`;
    }

    function walk(node) {
      if (node.type === 'Text' && node.text) {
        if (node.text.fallbackGlyphAssetId) {
          delete node.text.fallbackGlyphAssetId;
          delete node.meta?.needsOcr;
          node.layout.width = { mode: 'hug' };
          node.layout.height = { mode: 'hug' };
        }
        node.text.content = mutateText(node, node.text.content);
        if (node.text.style?.fontSize && node.text.style?.lineHeight?.unit === 'px' && node.text.style.lineHeight.value < node.text.style.fontSize * 1.2) {
          node.text.style.lineHeight = { value: round(node.text.style.fontSize * 1.25, 1), unit: 'px' };
        }
        delete node.text.spans;
      }
      if (node.children) node.children.forEach(walk);
    }

    walk(nextDoc.root);
    return nextDoc;
  }

  /** Diff two IR2 documents (e.g. default vs collapsed/toggled SVG) into a state patch definition */
  function diffStatesFromIR(baseIr, altIr, stateName = 'alt_state') {
    const baseMap = new Map();
    const altMap = new Map();

    function indexNodes(node, map) {
      map.set(node.id, node);
      if (node.children) node.children.forEach(c => indexNodes(c, map));
    }

    indexNodes(baseIr.root, baseMap);
    indexNodes(altIr.root, altMap);

    const patches = [];
    for (const [id, bNode] of baseMap.entries()) {
      const aNode = altMap.get(id);
      if (!aNode) {
        patches.push({ targetId: id, visible: false });
        continue;
      }
      const patch = { targetId: id };
      let changed = false;

      if (JSON.stringify(bNode.style || {}) !== JSON.stringify(aNode.style || {})) {
        patch.style = deepClone(aNode.style || {});
        changed = true;
      }
      if (bNode.type === 'Text' && bNode.text?.content !== aNode.text?.content) {
        patch.text = { content: aNode.text?.content || '' };
        changed = true;
      }
      if (
        bNode.layout?.boundingBox &&
        aNode.layout?.boundingBox &&
        (Math.abs(bNode.layout.boundingBox.width - aNode.layout.boundingBox.width) > 2 ||
          Math.abs(bNode.layout.boundingBox.height - aNode.layout.boundingBox.height) > 2)
      ) {
        patch.layout = {
          width: aNode.layout.width,
          height: aNode.layout.height
        };
        changed = true;
      }
      if (changed) patches.push(patch);
    }

    return {
      id: stateName,
      kind: 'custom',
      name: stateName,
      stateKey: stateName,
      defaultActive: false,
      patches
    };
  }

  /**
   * Render high-contrast anchored PNG crops for each unhydrated outlined glyph node (browser-only Canvas).
   * Using a known Chinese anchor ensures single short tokens (e.g. "P1") still trigger OCR line detection.
   */
  async function renderOcrGlyphCrops(irDoc) {
    if (typeof document === 'undefined' || !irDoc?.root) return [];
    const targets = [];
    function collect(node) {
      if (node.type === 'Text' && node.meta?.needsOcr && node.text?.fallbackGlyphAssetId) {
        const asset = irDoc.assets?.[node.text.fallbackGlyphAssetId];
        if (asset?.content) targets.push({ id: node.id, box: node.layout?.boundingBox || { width: 40, height: 16 }, svg: asset.content });
      }
      if (node.children) node.children.forEach(collect);
    }
    collect(irDoc.root);
    if (targets.length === 0) return [];

    const out = [];
    for (const it of targets) {
      const bh = Math.max(8, it.box.height || 16);
      const bw = Math.max(8, it.box.width || 32);
      const targetH = Math.max(36, Math.min(48, Math.round(bh * 2.2)));
      const scale = targetH / bh;
      const w = Math.max(12, Math.ceil(bw * scale));
      const padX = 28;
      const padY = 12;

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(160, w + padX * 2);
      canvas.height = targetH + padY * 2;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Force opaque black ink for crisp OCR on light/semi-transparent glyphs
      const monoSvg = it.svg
        .replace(/fill="(?!none)[^"]*"/gi, 'fill="#000000"')
        .replace(/fill-opacity="[^"]*"/gi, 'fill-opacity="1"')
        .replace(/opacity="[^"]*"/gi, 'opacity="1"');

      const blob = new Blob([monoSvg], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            ctx.drawImage(img, padX, padY, w, targetH);
            URL.revokeObjectURL(url);
            resolve();
          };
          img.onerror = (err) => {
            URL.revokeObjectURL(url);
            reject(err);
          };
          img.src = url;
        });
        out.push({
          id: it.id,
          pngBase64: canvas.toDataURL('image/png'),
          minWordX: 0
        });
      } catch (_) { }
    }
    return out;
  }

  /**
   * Fit exact integer fontSize & fontWeight for a known string against its SVG glyph box
   * using real TextMetrics (no snap-table or magic ratio estimation).
   */
  function fitTextMetricsSync(measureFn, text, targetBox, inkDensityProbeFn = null, svgDensity = null) {
    const tw = Math.max(1, Number.isFinite(targetBox?.width) ? targetBox.width : 16);
    const th = Math.max(1, Number.isFinite(targetBox?.height) ? targetBox.height : 14);
    if (typeof measureFn !== 'function') {
      const fallbackFs = Math.max(8, Math.min(120, Math.round(th)));
      return { fontSize: fallbackFs, fontWeight: 400, lineHeight: { value: round(Math.max(th, fallbackFs * 1.25), 1), unit: 'px' } };
    }
    const rawText = String(text ?? '');
    const explicitLines = rawText.split('\n').filter(Boolean);
    const linesToMeasure = explicitLines.length > 0 ? explicitLines : [rawText || 'A'];
    const sampleLine = linesToMeasure.reduce((a, b) => (b.length > a.length ? b : a), linesToMeasure[0]);

    const estimateVisualLines = (fs, fw, sampleMw) => {
      if (linesToMeasure.length === 1) {
        return sampleMw <= tw * 1.05 ? 1 : Math.ceil(sampleMw / tw);
      }
      let total = 0;
      for (const line of linesToMeasure) {
        const ltm = measureFn(fs, fw, line);
        const lw = ltm
          ? Math.max(1, (Number.isFinite(ltm.actualBoundingBoxLeft) ? ltm.actualBoundingBoxLeft : 0) +
              (Number.isFinite(ltm.actualBoundingBoxRight) ? ltm.actualBoundingBoxRight : (Number.isFinite(ltm.width) ? ltm.width : 0)))
          : tw;
        total += lw <= tw * 1.05 ? 1 : Math.ceil(lw / tw);
      }
      return Math.max(linesToMeasure.length, total);
    };

    const minFs = 8;
    const maxFs = Math.min(120, Math.max(16, Math.ceil(th * 2.5)));
    const candidates = [];
    const fallbackCandidates = [];

    for (let fs = minFs; fs <= maxFs; fs++) {
      let tm;
      try {
        tm = measureFn(fs, 400, sampleLine);
      } catch (_) {
        continue;
      }
      if (!tm) continue;
      const asc = Number.isFinite(tm.actualBoundingBoxAscent) ? tm.actualBoundingBoxAscent : 0;
      const desc = Number.isFinite(tm.actualBoundingBoxDescent) ? tm.actualBoundingBoxDescent : 0;
      const mh = Math.max(1, asc + desc);
      const left = Number.isFinite(tm.actualBoundingBoxLeft) ? tm.actualBoundingBoxLeft : 0;
      const right = Number.isFinite(tm.actualBoundingBoxRight) ? tm.actualBoundingBoxRight : (Number.isFinite(tm.width) ? tm.width : 0);
      const mw = Math.max(1, left + right);

      const estLines = estimateVisualLines(fs, 400, mw);
      const estLineStep = Math.max(mh * 1.15, fs * 1.3);
      const expectedTotalH = estLines === 1 ? mh : mh + (estLines - 1) * estLineStep;

      const hErr = Math.abs(expectedTotalH - th) / th;
      const wErr = estLines === 1
        ? Math.abs(mw - tw) / tw
        : (mw < tw ? (tw - mw) / tw : Math.abs(mw / estLines - tw * 0.85) / tw);
      const score = hErr * 3.0 + wErr * 1.2;
      if (hErr <= 0.16) {
        candidates.push({ fs, mh, mw, estLines, hErr, wErr, score });
      } else if (hErr <= 0.30) {
        fallbackCandidates.push({ fs, mh, mw, estLines, hErr, wErr, score });
      }
    }

    const pool = candidates.length > 0 ? candidates : fallbackCandidates;
    if (pool.length === 0) {
      return { fontSize: Math.max(10, round(th)), fontWeight: 400, lineHeight: { value: round(th + 0.5, 1), unit: 'px' } };
    }

    pool.sort((a, b) => a.score - b.score);
    const bestGeo = pool[0];
    let best = { fontSize: bestGeo.fs, fontWeight: 400, mh: bestGeo.mh, estLines: bestGeo.estLines, score: bestGeo.score };

    if (typeof inkDensityProbeFn === 'function' && svgDensity !== null && Number.isFinite(svgDensity)) {
      const topFs = pool.slice(0, 2).filter(c => c.score <= bestGeo.score + 0.04);
      let bestCombined = Infinity;
      for (const cand of topFs) {
        for (const fw of [400, 500, 600, 700]) {
          let probe;
          try {
            probe = inkDensityProbeFn(cand.fs, fw, sampleLine);
          } catch (_) {
            continue;
          }
          if (!probe || !Number.isFinite(probe.mh) || !Number.isFinite(probe.mw) || !Number.isFinite(probe.density)) continue;
          const estLines = estimateVisualLines(cand.fs, fw, probe.mw);
          const estLineStep = Math.max(probe.mh * 1.15, cand.fs * 1.3);
          const expectedTotalH = estLines === 1 ? probe.mh : probe.mh + (estLines - 1) * estLineStep;
          const hErr = Math.abs(expectedTotalH - th) / th;
          const wErr = estLines === 1
            ? Math.abs(probe.mw - tw) / tw
            : (probe.mw < tw ? (tw - probe.mw) / tw : Math.abs(probe.mw / estLines - tw * 0.85) / tw);
          const dErr = Math.abs(probe.density - svgDensity);
          const fwPrior = fw === 400 ? 0 : (fw === 500 ? 0.025 : 0.065);
          const total = hErr * 1.4 + wErr * 1.2 + dErr * 2.6 + fwPrior;
          if (total < bestCombined) {
            bestCombined = total;
            best = { fontSize: cand.fs, fontWeight: fw, mh: probe.mh, estLines, score: total };
          }
        }
      }
    }

    const fitLineH = best.estLines <= 1
      ? round(Math.max(th, Math.min(th + 1.5, best.mh + 0.5)), 1)
      : round(Math.max(best.fontSize * 1.15, Math.min(best.fontSize * 1.6, (th - best.mh) / (best.estLines - 1))), 1);

    return {
      fontSize: best.fontSize,
      fontWeight: best.fontWeight,
      lineHeight: { value: fitLineH, unit: 'px' }
    };
  }

  /**
   * Calibrate exact fontSize / fontWeight / lineHeight for outlined-text nodes once their strings are known.
   * Returns an enriched patch map ready for applyVlmPatch().
   */
  async function calibrateOutlinedTextTypography(irDoc, patchObj) {
    if (!patchObj || typeof patchObj !== 'object') return patchObj;
    const textMap = patchObj.texts && typeof patchObj.texts === 'object' ? patchObj.texts : patchObj;
    const enriched = deepClone(textMap);
    if (typeof document === 'undefined' || !irDoc?.root) return enriched;

    const nodesById = new Map();
    function collect(node) {
      nodesById.set(node.id, node);
      if (node.children) node.children.forEach(collect);
    }
    collect(irDoc.root);

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return enriched;

    const defaultStack = '"PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

    for (const [id, entry] of Object.entries(enriched)) {
      const node = nodesById.get(id);
      if (!node || node.type !== 'Text') continue;
      if (typeof entry === 'object' && entry.fontSize) continue; // Respect explicit caller override

      const textStr = typeof entry === 'string' ? entry : entry?.content;
      if (typeof textStr !== 'string' || !textStr.trim()) continue;

      const assetId = node.text?.fallbackGlyphAssetId;
      const asset = assetId ? irDoc.assets?.[assetId] : null;
      const targetBox = asset?.intrinsicSize || node.layout?.boundingBox;
      if (!targetBox || targetBox.width <= 0 || targetBox.height <= 0) continue;

      const fam = node.text?.style?.fontFamily?.length
        ? node.text.style.fontFamily.join(', ')
        : defaultStack;

      let svgDensity = null;
      if (asset?.content) {
        try {
          const w2 = Math.max(20, Math.round(targetBox.width * 2));
          const h2 = Math.max(20, Math.round(targetBox.height * 2));
          canvas.width = w2;
          canvas.height = h2;
          ctx.clearRect(0, 0, w2, h2);
          const monoSvg = asset.content
            .replace(/fill="(?!none)[^"]*"/gi, 'fill="#000000"')
            .replace(/fill-opacity="[^"]*"/gi, 'fill-opacity="1"')
            .replace(/opacity="[^"]*"/gi, 'opacity="1"');
          const url = URL.createObjectURL(new Blob([monoSvg], { type: 'image/svg+xml;charset=utf-8' }));
          await new Promise((res, rej) => {
            const img = new Image();
            img.onload = () => { ctx.drawImage(img, 0, 0, w2, h2); URL.revokeObjectURL(url); res(); };
            img.onerror = (err) => { URL.revokeObjectURL(url); rej(err); };
            img.src = url;
          });
          const data = ctx.getImageData(0, 0, w2, h2).data;
          let sumAlpha = 0;
          for (let k = 3; k < data.length; k += 4) sumAlpha += data[k];
          svgDensity = sumAlpha / (w2 * h2 * 255);
        } catch (_) {
          svgDensity = null;
        }
      }

      const measureFn = (fs, fw, str) => {
        ctx.font = `${fw} ${fs}px ${fam}`;
        return ctx.measureText(str);
      };

      const densityProbeFn = (fs, fw, str) => {
        ctx.font = `${fw} ${fs * 2}px ${fam}`;
        const tm = ctx.measureText(str);
        const cw = Math.max(20, Math.ceil((tm.actualBoundingBoxLeft || 0) + (tm.actualBoundingBoxRight || tm.width || 20)));
        const ch = Math.max(20, Math.ceil((tm.actualBoundingBoxAscent || fs * 1.5) + (tm.actualBoundingBoxDescent || 0)));
        canvas.width = cw;
        canvas.height = ch;
        ctx.clearRect(0, 0, cw, ch);
        ctx.fillStyle = '#000000';
        ctx.font = `${fw} ${fs * 2}px ${fam}`;
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(str, tm.actualBoundingBoxLeft || 0, tm.actualBoundingBoxAscent || fs * 1.5);
        const cd = ctx.getImageData(0, 0, cw, ch).data;
        let cInk = 0;
        for (let k = 3; k < cd.length; k += 4) cInk += cd[k];
        return {
          mh: ch / 2,
          mw: cw / 2,
          density: cInk / (cw * ch * 255)
        };
      };

      const fitted = fitTextMetricsSync(measureFn, textStr, targetBox, densityProbeFn, svgDensity);
      const fittedWidth = measureFn(fitted.fontSize, fitted.fontWeight, textStr).width || 0;
      if (node.meta?.needsOcr && targetBox.width >= 40 && fittedWidth < targetBox.width * 0.56) {
        delete enriched[id];
        continue;
      }
      enriched[id] = {
        ...(typeof entry === 'object' ? entry : { content: textStr }),
        fontSize: fitted.fontSize,
        fontWeight: fitted.fontWeight,
        lineHeight: fitted.lineHeight
      };
    }

    return enriched;
  }

  return {
    exportPng,
    computeTightTruthViewBox,
    buildCompactManifest,
    buildVlmPrompt,
    applyVlmPatch,
    renderOcrGlyphCrops,
    fitTextMetricsSync,
    calibrateOutlinedTextTypography,
    transformKeyValueFields,
    applyStressTestTexts,
    diffStatesFromIR
  };
});
