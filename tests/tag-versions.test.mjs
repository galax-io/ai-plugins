import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// scripts/tag-versions.mjs names the tags a merged change of a plugin version owes (BCKLG-1297): `<plugin>/vX.Y.Z`
// for each plugin whose `plugin.meta.json` version is new or changed. Hermetic: real git against a local bare
// repository, no network, no credentials.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '..', 'scripts', 'tag-versions.mjs');
const NULL_SHA = '0000000000000000000000000000000000000000';

// `-c` rather than `config`, so nothing in the developer's own gitconfig reaches the fixture (signing, hooks, a
// global ignore of `plugins/`).
const GIT_FLAGS = [
  '-c',
  'user.name=Test User',
  '-c',
  'user.email=test@example.com',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'tag.gpgsign=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.excludesFile=/dev/null',
];

function git(cwd, ...args) {
  return execFileSync('git', [...GIT_FLAGS, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gpk-tag-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePlugins(work, versions) {
  for (const [name, version] of Object.entries(versions)) {
    mkdirSync(path.join(work, 'plugins', name), { recursive: true });
    writeFileSync(path.join(work, 'plugins', name, 'plugin.meta.json'), `${JSON.stringify({ name, version }, null, 2)}\n`);
  }
}

/** A clone on main with its bare origin; `base` is the commit that holds the first versions. */
function newRepo(versions = { alpha: '1.0.0', beta: '2.0.0' }) {
  const dir = tempDir();
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', work);
  git(work, 'remote', 'add', 'origin', origin);
  writePlugins(work, versions);
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'feat: base');
  git(work, 'push', '-q', 'origin', 'main');
  const repo = { work, origin, base: git(work, 'rev-parse', 'HEAD') };
  repo.change = (message, next) => {
    writePlugins(work, next);
    git(work, 'add', '.');
    git(work, 'commit', '-q', '--allow-empty', '-m', message);
    git(work, 'push', '-q', 'origin', 'main');
    return git(work, 'rev-parse', 'HEAD');
  };
  repo.hasTag = (name) => hasRef(work, name);
  repo.remoteHasTag = (name) => hasRef(origin, name);
  repo.tag = (name, rev) => {
    git(work, 'tag', name, rev);
    git(work, 'push', '-q', 'origin', `refs/tags/${name}`);
  };
  return repo;
}

function hasRef(cwd, tag) {
  try {
    git(cwd, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`);
    return true;
  } catch {
    return false;
  }
}

/** A negative assertion proves nothing without the script: every run starts by requiring it. */
function run(repo, ...args) {
  assert.ok(existsSync(SCRIPT), 'scripts/tag-versions.mjs exists');
  const result = spawnSync('node', [SCRIPT, '--root', repo.work, ...args], { encoding: 'utf8' });
  const output = `${result.stdout}${result.stderr}`;
  return { code: result.status, output, lines: output.split('\n').filter(Boolean) };
}

test('a plugin whose version changed is named, and only that plugin', () => {
  const repo = newRepo();
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  const result = run(repo, repo.base, head);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(
    result.lines.filter((line) => line.startsWith('tag ')),
    ['tag alpha/v1.0.1'],
  );
});

test('without --push nothing is tagged', () => {
  const repo = newRepo();
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  run(repo, repo.base, head);
  assert.equal(repo.hasTag('alpha/v1.0.1'), false);
});

test('--push tags the commit, here and on the remote', () => {
  const repo = newRepo();
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  const result = run(repo, repo.base, head, '--push');
  assert.equal(result.code, 0, result.output);
  assert.equal(git(repo.work, 'rev-parse', 'alpha/v1.0.1^{commit}'), head);
  assert.ok(repo.remoteHasTag('alpha/v1.0.1'));
});

test('a tag that exists is skipped and never moved', () => {
  const repo = newRepo();
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  run(repo, repo.base, head, '--push');
  const later = repo.change('docs: later', { alpha: '1.0.1', beta: '2.0.0' });
  const result = run(repo, repo.base, later, '--push');
  assert.equal(result.code, 0, result.output);
  assert.ok(result.lines.includes('skip alpha/v1.0.1 (exists)'), result.output);
  assert.equal(git(repo.work, 'rev-parse', 'alpha/v1.0.1^{commit}'), head);
});

test('two plugins that changed are both named', () => {
  const repo = newRepo();
  const head = repo.change('feat: both', { alpha: '1.1.0', beta: '2.0.1' });
  const result = run(repo, repo.base, head);
  assert.deepEqual(
    result.lines.filter((line) => line.startsWith('tag ')).sort(),
    ['tag alpha/v1.1.0', 'tag beta/v2.0.1'],
  );
});

test('a plugin that is new is tagged', () => {
  const repo = newRepo();
  const head = repo.change('feat: a new plugin', { alpha: '1.0.0', beta: '2.0.0', gamma: '0.1.0' });
  const result = run(repo, repo.base, head);
  assert.deepEqual(
    result.lines.filter((line) => line.startsWith('tag ')),
    ['tag gamma/v0.1.0'],
  );
});

test('an unchanged version tags nothing', () => {
  const repo = newRepo();
  const head = repo.change('docs: nothing moves', { alpha: '1.0.0', beta: '2.0.0' });
  const result = run(repo, repo.base, head, '--push');
  assert.equal(result.code, 0, result.output);
  assert.equal(result.lines.filter((line) => line.startsWith('tag ')).length, 0, result.output);
});

test('no previous revision: nothing is tagged, the whole tree is not read as new', () => {
  const repo = newRepo();
  const result = run(repo, NULL_SHA, repo.base, '--push');
  assert.equal(result.code, 0, result.output);
  assert.equal(repo.hasTag('alpha/v1.0.0'), false);
  assert.equal(repo.hasTag('beta/v2.0.0'), false);
});

test('a version that is not X.Y.Z is refused and nothing is tagged', () => {
  const repo = newRepo();
  const head = repo.change('fix: a bad version', { alpha: '1.0', beta: '2.0.1' });
  const result = run(repo, repo.base, head, '--push');
  assert.equal(result.code, 1, result.output);
  assert.equal(repo.hasTag('beta/v2.0.1'), false);
});

test('--push refuses a commit that is not on main', () => {
  const repo = newRepo();
  git(repo.work, 'checkout', '-q', '-b', 'topic');
  writePlugins(repo.work, { alpha: '1.0.1', beta: '2.0.0' });
  git(repo.work, 'add', '.');
  git(repo.work, 'commit', '-q', '-m', 'fix: on a branch');
  const head = git(repo.work, 'rev-parse', 'HEAD');
  const result = run(repo, repo.base, head, '--push');
  assert.equal(result.code, 1, result.output);
  assert.equal(repo.hasTag('alpha/v1.0.1'), false);
  assert.equal(repo.remoteHasTag('alpha/v1.0.1'), false);
});

// A run that GitHub dropped from the queue (one pending run is kept, the others are cancelled) owed its tags; the
// next run pays them, as long as the version has no tag and is above every tag its plugin has.
test('a version whose run was dropped is tagged by the next run', () => {
  const repo = newRepo();
  repo.tag('alpha/v1.0.0', repo.base);
  repo.tag('beta/v2.0.0', repo.base);
  const dropped = repo.change('fix: alpha, its run was cancelled', { alpha: '1.0.1', beta: '2.0.0' });
  const head = repo.change('fix: beta', { alpha: '1.0.1', beta: '2.0.1' });
  const result = run(repo, dropped, head, '--push');
  assert.equal(result.code, 0, result.output);
  assert.ok(result.lines.includes('tag alpha/v1.0.1'), result.output);
  assert.ok(result.lines.includes('tag beta/v2.0.1'), result.output);
  assert.ok(repo.remoteHasTag('alpha/v1.0.1'));
});

test('a version below the tags of its plugin is not caught up', () => {
  const repo = newRepo();
  repo.tag('alpha/v1.0.3', repo.base);
  const head = repo.change('docs: the tree holds a version below the tags', { alpha: '1.0.0', beta: '2.0.0' });
  const result = run(repo, repo.base, head, '--push');
  assert.equal(result.code, 0, result.output);
  assert.equal(repo.hasTag('alpha/v1.0.0'), false);
});

test('a plugin that was never tagged is not read as new while its version is unchanged', () => {
  const repo = newRepo();
  const head = repo.change('docs: alpha untouched', { alpha: '1.0.0', beta: '2.0.1' });
  const result = run(repo, repo.base, head);
  assert.deepEqual(
    result.lines.filter((line) => line.startsWith('tag ')),
    ['tag beta/v2.0.1'],
  );
});

test('wrong usage is refused', () => {
  const repo = newRepo();
  const result = run(repo, repo.base);
  assert.equal(result.code, 2, result.output);
});
