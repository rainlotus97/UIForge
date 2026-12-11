const fs = require('node:fs');
const path = require('node:path');
const { runProcess } = require('./jobs.cjs');
const { SHA, requireThat, id, inside } = require('./protocol.cjs');

const identity = ['-c', 'user.name=Delivery Runner', '-c', 'user.email=delivery@localhost',
  '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null')];
if (process.platform === 'win32') identity.push('-c', 'core.longpaths=true');

async function git(cwd, args, signal, raw = false) {
  const result = await runProcess('git', [...identity, ...args], { cwd, signal });
  requireThat(result.code === 0, `git ${args[0]}: ${result.stderr.trim() || result.stdout.trim()}`);
  return raw ? result.stdout : result.stdout.trim();
}

async function commitExists(repo, sha, signal) {
  requireThat(SHA.test(sha || ''), 'Expected a full commit SHA');
  requireThat(await git(repo, ['rev-parse', '--verify', `${sha}^{commit}`], signal) === sha, 'Invalid candidate commit');
}

async function worktree(repo, root, key, sha, signal) {
  id(key);
  await commitExists(repo, sha, signal);
  fs.mkdirSync(root, { recursive: true });
  const directory = inside(root, key);
  if (!fs.existsSync(directory)) {
    await git(repo, ['worktree', 'add', '--detach', '--', directory, sha], signal);
  } else {
    const registered = await git(repo, ['worktree', 'list', '--porcelain'], signal);
    requireThat(registered.split(/\r?\n/).some(line => line.startsWith('worktree ') &&
      path.resolve(line.slice('worktree '.length)) === directory), 'Worktree is not registered for this repository');
  }
  return directory;
}

async function removeWorktree(repo, directory) {
  await git(repo, ['worktree', 'remove', '--force', '--', directory]);
}

async function assemble(directory, shas, signal) {
  for (const sha of shas) {
    await commitExists(directory, sha, signal);
    const head = await git(directory, ['rev-parse', 'HEAD'], signal);
    const parent = await git(directory, ['rev-parse', `${sha}^`], signal);
    if (head === sha) continue;
    if (head === parent) await git(directory, ['merge', '--ff-only', sha], signal);
    else await git(directory, ['cherry-pick', sha], signal);
  }
  return git(directory, ['rev-parse', 'HEAD'], signal);
}

function splitFiles(output) {
  return output.split('\0').filter(Boolean);
}

async function changedFiles(directory, baseSha, signal) {
  const committedAndTracked = splitFiles(await git(directory, ['diff', '--no-renames', '--name-only', '-z', baseSha, '--'], signal, true));
  const untracked = splitFiles(await git(directory, ['ls-files', '--others', '--exclude-standard', '-z'], signal, true));
  return [...new Set([...committedAndTracked, ...untracked])];
}

module.exports = { git, commitExists, worktree, removeWorktree, assemble, changedFiles };
