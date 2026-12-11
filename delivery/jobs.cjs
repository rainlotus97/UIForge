const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { id, json, requireThat } = require('./protocol.cjs');

function database(root, name) {
  fs.mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(path.join(root, `${name}.sqlite`));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
  return db;
}

function runProcess(command, args, { cwd, signal, timeout = 300000, input, onSpawn, maxCapture = 2 ** 20 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Canceled'));
    let child;
    // These two Windows shims are Node programs. Launch their actual entry point
    // so arguments keep the same semantics as spawn on other platforms.
    if (process.platform === 'win32' && ['codex', 'claude'].includes(command)) {
      const suffix = command === 'codex' ? '@openai/codex/bin/codex.js' : '@anthropic-ai/claude-code/cli.js';
      const script = path.join(process.env.APPDATA || '', 'npm', 'node_modules', suffix);
      if (fs.existsSync(script)) {
        args = [script, ...args];
        command = process.execPath;
      }
    }
    child = spawn(command, args, {
      cwd, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    child.once('spawn', () => onSpawn?.(child.pid));
    let stdout = '';
    let stderr = '';
    let stopped = null;
    const terminate = reason => {
      if (stopped) return;
      stopped = reason;
      if (!child.pid) return;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    };
    const onAbort = () => terminate('Canceled');
    const timer = setTimeout(() => terminate('Command timed out'), timeout);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8').on('data', data => { stdout = (stdout + data).slice(-maxCapture); });
    child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-maxCapture); });
    child.on('error', error => { cleanup(); reject(error); });
    child.on('close', code => {
      cleanup();
      if (stopped) reject(Object.assign(new Error(stopped), { stdout, stderr }));
      else resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function stageJobs(db, perform) {
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, request TEXT NOT NULL, state TEXT NOT NULL, result TEXT, updated TEXT NOT NULL
  )`);
  const active = new Map();
  const read = key => {
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id(key, 'job ID'));
    requireThat(row, 'Unknown job');
    return {
      jobId: row.id, state: row.state, updated: row.updated,
      result: row.result && JSON.parse(row.result)
    };
  };
  const set = (key, state, result) => db.prepare('UPDATE jobs SET state=?, result=?, updated=? WHERE id=?')
    .run(state, result ? json(result) : null, new Date().toISOString(), key);
  // Existing running jobs can only belong to a previous instance of this service.
  db.prepare("UPDATE jobs SET state='INTERRUPTED', updated=? WHERE state IN ('RUNNING','STOPPING','QUEUED')")
    .run(new Date().toISOString());

  function start(request) {
    const key = request.jobKey ? id(request.jobKey, 'job key') : randomUUID();
    const body = json(request);
    const old = db.prepare('SELECT request FROM jobs WHERE id = ?').get(key);
    if (old) {
      requireThat(old.request === body, 'Job key already identifies different inputs');
      return read(key);
    }
    db.prepare("INSERT INTO jobs VALUES (?, ?, 'QUEUED', NULL, ?)").run(key, body, new Date().toISOString());
    const control = new AbortController();
    active.set(key, control);
    setImmediate(async () => {
      try {
        if (control.signal.aborted) return set(key, 'CANCELED', { status: 'CANCELED' });
        set(key, 'RUNNING');
        const result = await perform(request, { key, signal: control.signal });
        set(key, control.signal.aborted ? 'CANCELED' : 'FINISHED', result);
      } catch (error) {
        set(key, control.signal.aborted ? 'CANCELED' : 'FINISHED', {
          status: control.signal.aborted ? 'CANCELED' : 'UNAVAILABLE', code: error.code || 'EXECUTION_ERROR',
          message: error.message
        });
      } finally {
        active.delete(key);
      }
    });
    return read(key);
  }

  function cancel(key) {
    const current = read(key);
    if (!active.has(key) || current.state === 'STOPPING') return current;
    set(key, 'STOPPING');
    active.get(key).abort();
    return read(key);
  }
  return { start, status: read, cancel };
}

module.exports = { database, runProcess, stageJobs };
