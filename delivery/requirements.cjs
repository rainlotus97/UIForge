const { randomUUID } = require('node:crypto');
const { VERSION, SHA, PLATFORMS, id, requireThat, isRecord, artifactRef, revisionFor, json } = require('./protocol.cjs');
const { object, record, string, integer, tool } = require('./mcp.cjs');

function validateBaseline(draft) {
  requireThat(isRecord(draft) && draft.version === VERSION, 'Unsupported requirements contract');
  id(draft.project, 'project');
  requireThat(PLATFORMS.includes(draft.platform) && SHA.test(draft.baseSha || ''), 'Choose one platform and pin baseSha');
  requireThat(Array.isArray(draft.behaviors) && draft.behaviors.length &&
    Array.isArray(draft.cases) && Array.isArray(draft.tasks) && draft.tasks.length, 'Behaviors, cases and tasks must be defined');
  function unique(rows, kind) {
    const ids = new Set();
    for (const row of rows) {
      id(row.id, kind);
      requireThat(!ids.has(row.id), `Duplicate ${kind}: ${row.id}`);
      ids.add(row.id);
    }
    return ids;
  }
  const behaviorIds = unique(draft.behaviors, 'behavior');
  const caseIds = unique(draft.cases, 'case');
  const taskIds = unique(draft.tasks, 'task');
  const components = unique(draft.components || [], 'component instance');
  for (const component of draft.components || []) {
    requireThat(artifactRef(component.ref).type === 'ui-forge/component', 'Expected a UI Forge component');
  }
  const operations = new Set();
  for (const endpoints of Object.values(draft.openapi?.paths || {})) {
    for (const operation of Object.values(endpoints)) {
      if (operation?.operationId) {
        requireThat(!operations.has(operation.operationId), `Duplicate operationId: ${operation.operationId}`);
        operations.add(operation.operationId);
      }
    }
  }
  for (const behavior of draft.behaviors) {
    requireThat(typeof behavior.requirement === 'string' && behavior.requirement.trim() &&
      typeof behavior.flow === 'string' && behavior.flow.trim(), `${behavior.id}: requirement and flow are required`);
    requireThat(behavior.cases?.length && behavior.cases.every(key => caseIds.has(key)), `${behavior.id}: missing acceptance case`);
    requireThat(['none', 'reuse', 'add', 'change'].includes(behavior.api?.decision), `${behavior.id}: choose an API decision`);
    const uses = behavior.api.operations || [];
    requireThat(behavior.api.decision === 'none' ? !uses.length :
      uses.length && uses.every(use => operations.has(use)), `${behavior.id}: invalid OpenAPI operation`);
    requireThat(['none', 'component', 'new_page', 'modify_page'].includes(behavior.ui?.kind), `${behavior.id}: choose a UI kind`);
    if (['new_page', 'modify_page'].includes(behavior.ui.kind)) {
      requireThat(typeof behavior.ui.route === 'string' && behavior.ui.route.trim(), `${behavior.id}: UI route is required`);
    }
    for (const binding of behavior.ui.bindings || []) {
      requireThat(components.has(binding.instance) && typeof binding.node === 'string' && binding.node.trim() &&
        typeof binding.event === 'string' && binding.event.trim(), `${behavior.id}: invalid component binding`);
    }
    for (const enumName of behavior.api.enums || []) {
      requireThat(Array.isArray(draft.openapi?.components?.schemas?.[enumName]?.enum) &&
        draft.openapi.components.schemas[enumName].enum.length, `${behavior.id}: unknown OpenAPI enum ${enumName}`);
    }
  }
  for (const test of draft.cases) {
    id(test.check, 'check');
    requireThat(typeof test.expected === 'string' && test.expected.trim() && taskIds.has(test.owner), `${test.id}: expected outcome and task owner are required`);
  }
  const paths = [];
  const byId = new Map(draft.tasks.map(task => [task.id, task]));
  for (const task of draft.tasks) {
    requireThat(task.behaviors?.length && task.behaviors.every(behavior => behaviorIds.has(behavior)), `${task.id}: unknown behavior`);
    requireThat(typeof task.title === 'string' && task.title.trim(), `${task.id}: title is required`);
    for (const scope of task.paths || []) {
      requireThat(typeof scope === 'string' && scope.length && !/^[./]|[\\:\x00]/.test(scope) &&
        !scope.split('/').some(part => !part || part === '.' || part === '..'), `${task.id}: invalid write scope`);
      const folded = scope.toLowerCase();
      requireThat(!paths.some(([other, owner]) => owner !== task.id &&
        (folded === other || folded.startsWith(`${other}/`) || other.startsWith(`${folded}/`))), `${task.id}: overlapping write ownership for ${scope}`);
      paths.push([folded, task.id]);
    }
    requireThat(task.paths?.length, `${task.id}: write scope is required`);
    requireThat((task.dependsOn || []).every(dep => taskIds.has(dep)), `${task.id}: unknown dependency`);
  }
  requireThat([...behaviorIds].every(behavior => draft.tasks.some(task => task.behaviors.includes(behavior))), 'Some behaviors have no development task');
  const visiting = new Set();
  const done = new Set();
  function visit(key) {
    if (done.has(key)) return;
    requireThat(!visiting.has(key), `Task dependency cycle at ${key}`);
    visiting.add(key);
    for (const dep of byId.get(key).dependsOn || []) visit(dep);
    visiting.delete(key);
    done.add(key);
  }
  draft.tasks.forEach(task => visit(task.id));
  return { order: [...done], revision: revisionFor(draft) };
}

function requirementTools(db, artifacts) {
  db.exec(`CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, version INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS draft_revisions (id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(id,version));`);
  function read(draftId, version) {
    id(draftId, 'draft ID');
    const row = version === undefined ? db.prepare('SELECT * FROM drafts WHERE id=?').get(draftId)
      : db.prepare('SELECT * FROM draft_revisions WHERE id=? AND version=?').get(draftId, version);
    requireThat(row, 'Unknown draft/version');
    return { draftId: row.id, draftVersion: row.version, draft: JSON.parse(row.body) };
  }
  return {
    create_draft: tool('Create an independently editable requirement draft.', object({ draft: record }, ['draft']), ({ draft }) => {
      const draftId = randomUUID();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO drafts VALUES (?, 1, ?)').run(draftId, json(draft));
        db.prepare('INSERT INTO draft_revisions VALUES (?, 1, ?)').run(draftId, json(draft));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return read(draftId);
    }),
    get_draft: tool('Read the current or a previous draft revision.', object({ draftId: string, version: integer }, ['draftId']),
      ({ draftId, version }) => read(draftId, version)),
    update_draft: tool('Replace a draft using optimistic version locking.', object({ draftId: string, version: integer, draft: record }, ['draftId', 'version', 'draft']),
      ({ draftId, version, draft }) => {
        db.exec('BEGIN IMMEDIATE');
        try {
          const update = db.prepare('UPDATE drafts SET version=version+1, body=? WHERE id=? AND version=?').run(json(draft), draftId, version);
          requireThat(update.changes === 1, 'Draft changed; reload before editing');
          db.prepare('INSERT INTO draft_revisions VALUES (?, ?, ?)').run(draftId, version + 1, json(draft));
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        return read(draftId, version + 1);
      }),
    validate_draft: tool('Validate a draft and return the task order and exact revision hash.', object({ draft: record }, ['draft']),
      ({ draft }) => validateBaseline(draft)),
    freeze_draft: tool('Freeze the exact human-approved draft version and return its portable baseline.',
      object({ draftId: string, version: integer, approval: string }, ['draftId', 'version', 'approval']),
      ({ draftId, version, approval }) => {
        const current = read(draftId);
        requireThat(current.draftVersion === version, 'Draft has changed since approval');
        const { draft } = current;
        const compiled = validateBaseline(draft);
        requireThat(approval === compiled.revision, 'Approval must equal the current revision hash');
        const ref = artifacts.put('requirements/baseline', draft);
        return { ref, baseline: draft, ...compiled };
      })
  };
}

module.exports = { validateBaseline, requirementTools };
