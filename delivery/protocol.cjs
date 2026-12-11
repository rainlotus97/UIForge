const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const VERSION = 'delivery/v1';
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const PLATFORMS = ['web', 'arkui'];
const VERDICTS = ['PASS', 'FAIL', 'REVIEW', 'NOT_RUN', 'UNAVAILABLE', 'CANCELED'];

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function json(value) {
  return JSON.stringify(canonical(value));
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function id(value, label = 'ID') {
  requireThat(typeof value === 'string' && ID.test(value), `Invalid ${label}`);
  return value;
}

function artifactRef(ref) {
  requireThat(isRecord(ref) && ref.version === VERSION && typeof ref.type === 'string' &&
    typeof ref.sha256 === 'string' && HASH.test(ref.sha256), 'Invalid artifact reference');
  return ref;
}

function inside(root, filename) {
  requireThat(typeof filename === 'string' && filename && !path.isAbsolute(filename), 'Expected a relative file path');
  const resolved = path.resolve(root, filename);
  const rel = path.relative(root, resolved);
  requireThat(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel), 'File path escapes its root');
  return resolved;
}

function existingInside(root, filename) {
  const base = fs.realpathSync(root);
  const resolved = fs.realpathSync(inside(base, filename));
  return inside(base, path.relative(base, resolved));
}

function writeAtomic(filename, bytes) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temp = `${filename}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, bytes, { flag: 'wx' });
  try { fs.renameSync(temp, filename); }
  catch (error) {
    if (!fs.existsSync(filename) || !fs.readFileSync(filename).equals(Buffer.from(bytes))) throw error;
  } finally { fs.rmSync(temp, { force: true }); }
}

function artifacts(root) {
  return {
    put(type, bytes) {
      bytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(json(bytes));
      const ref = { version: VERSION, type, sha256: hash(bytes) };
      const filename = path.join(root, ref.sha256);
      if (!fs.existsSync(filename)) writeAtomic(filename, bytes);
      return ref;
    },
    get(ref) {
      const { sha256 } = artifactRef(ref);
      const bytes = fs.readFileSync(path.join(root, sha256));
      requireThat(hash(bytes) === sha256, 'Artifact checksum mismatch');
      return bytes;
    }
  };
}

function revisionFor(spec) {
  return hash(json(spec));
}

function evidence(request, check, status, details = {}) {
  requireThat(VERDICTS.includes(status), 'Invalid verdict');
  return {
    version: VERSION, check, status, candidateSha: request.candidateSha,
    revision: request.revision, platform: request.platform, ...details
  };
}

function verifyGate(request, checks, required) {
  return required.filter(check => !checks.some(result => result.check === check &&
    result.version === VERSION && result.status === 'PASS' && result.candidateSha === request.candidateSha &&
    result.revision === request.revision && result.platform === request.platform));
}

function missingFunctionalCases(cases, checks) {
  const approved = cases.filter(test => test.check === 'functional');
  const executed = checks.flatMap(check => check.check === 'functional' ? (check.cases || []) : []);
  if (approved.length === 0) return ['functional'];
  return approved.filter(test => {
    const matched = executed.filter(row => row.id === test.id);
    return matched.length !== 1 || matched[0].status !== 'PASS';
  }).map(test => test.id);
}

function executionRequest(value, requireCandidate = false) {
  requireThat(isRecord(value) && value.version === VERSION, 'Unsupported execution contract');
  id(value.project, 'project');
  requireThat(HASH.test(value.revision || '') && PLATFORMS.includes(value.platform), 'Invalid revision or platform');
  if (requireCandidate || value.candidateSha) requireThat(SHA.test(value.candidateSha || ''), 'Candidate must be a full commit SHA');
  if (value.jobKey) id(value.jobKey, 'job key');
  return value;
}

module.exports = {
  VERSION, SHA, HASH, PLATFORMS, VERDICTS, requireThat, json, hash, isRecord, id, artifactRef,
  inside, existingInside, writeAtomic, artifacts, revisionFor, evidence, verifyGate, missingFunctionalCases, executionRequest
};
