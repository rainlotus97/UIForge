(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.IR2 = root.IR2 || {};
    root.IR2.SnapshotSchema = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  function validateRuntimeSnapshot(snapshot) {
    const errors = [];
    if (!snapshot || typeof snapshot !== 'object') {
      return { valid: false, errors: ['Snapshot 不能为空。'] };
    }
    if (!snapshot.platform) errors.push('缺少 platform 字段。');
    if (!snapshot.viewport || !(snapshot.viewport.width > 0) || !(snapshot.viewport.height > 0)) {
      errors.push('viewport 尺寸无效。');
    }
    if (!snapshot.nodes || typeof snapshot.nodes !== 'object') {
      errors.push('缺少 nodes 字典。');
    } else {
      for (const [id, n] of Object.entries(snapshot.nodes)) {
        const b = n?.bounds;
        if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.width) || !Number.isFinite(b.height)) {
          errors.push(`节点 "${id}" 缺少合法 bounds。`);
        }
      }
    }
    return { valid: errors.length === 0, errors };
  }

  return { validateRuntimeSnapshot };
});
