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

const BOTH_MODES = [[], ['--push']];
const TAG_KINDS = [
  ['a lightweight', []],
  ['an annotated', ['-a', '-m', 'note']],
];

const meta = (name, version) => JSON.stringify({ name, version });

const commitOf = (cwd, tag) => git(cwd, 'rev-parse', `refs/tags/${tag}^{commit}`);

/** A tag that only origin holds, on a commit that both have. */
const tagOnOrigin = (repo, tag, rev, ...flags) => git(repo.origin, 'tag', ...flags, tag, rev);

/**
 * A tag on origin whose commit `work` never had: it is made in a second clone and only the tag is pushed. `manifest`
 * is the text of the plugin's manifest on that commit; null removes the file.
 */
function tagElsewhere(repo, tag, manifest, ...flags) {
  const dir = tempDir();
  const other = path.join(dir, 'other');
  git(dir, 'clone', '-q', repo.origin, other);
  const file = path.join(other, 'plugins', tag.split('/')[0], 'plugin.meta.json');
  if (manifest === null) rmSync(file);
  else writeFileSync(file, manifest);
  git(other, 'add', '-A');
  git(other, 'commit', '-q', '--allow-empty', '-m', `chore: the commit of ${tag}`);
  git(other, 'tag', ...flags, tag);
  git(other, 'push', '-q', 'origin', `refs/tags/${tag}`);
  return git(other, 'rev-parse', 'HEAD');
}

/** A commit off main, here only, with the given text as the manifest of a plugin; null removes the file. */
function commitAside(repo, name, manifest) {
  git(repo.work, 'checkout', '-q', '-b', 'aside');
  const file = path.join(repo.work, 'plugins', name, 'plugin.meta.json');
  if (manifest === null) rmSync(file);
  else writeFileSync(file, manifest);
  git(repo.work, 'add', '-A');
  git(repo.work, 'commit', '-q', '-m', 'chore: aside');
  const sha = git(repo.work, 'rev-parse', 'HEAD');
  git(repo.work, 'checkout', '-q', 'main');
  git(repo.work, 'branch', '-q', '-D', 'aside');
  return sha;
}

/** A commit of main that holds the given text as the manifest of a plugin. */
function changeManifest(repo, name, manifest) {
  writeFileSync(path.join(repo.work, 'plugins', name, 'plugin.meta.json'), manifest);
  git(repo.work, 'add', '-A');
  git(repo.work, 'commit', '-q', '-m', 'chore: a manifest');
  git(repo.work, 'push', '-q', 'origin', 'main');
  return git(repo.work, 'rev-parse', 'HEAD');
}

const loseOrigin = (repo) =>
  git(repo.work, 'remote', 'set-url', 'origin', path.join(repo.work, '..', 'gone.git'));

/** A copy that holds the last two commits of main and nothing before them. */
function shallowCopy(repo) {
  const dir = tempDir();
  const work = path.join(dir, 'shallow');
  git(dir, 'clone', '-q', '--depth', '2', `file://${repo.origin}`, work);
  return { work, origin: repo.origin };
}

/** Every tag here and on origin with the object it names. */
const tagState = (repo) => [repo.work, repo.origin].map((cwd) => git(cwd, 'for-each-ref', 'refs/tags'));

/** Code 0 and exactly these lines. Without --push goes first: it makes nothing, so --push then sees the same tags. */
function assertNamed(repo, before, after, expected, modes = BOTH_MODES) {
  for (const mode of modes) {
    const result = run(repo, before, after, ...mode);
    assert.deepEqual(result.lines, expected, `${mode}: ${result.output}`);
    assert.equal(result.code, 0, result.output);
  }
}

/** Code 1, exactly these lines, and no tag made or moved, here or on origin. */
function assertRefused(repo, before, after, expected, modes = BOTH_MODES) {
  for (const mode of modes) {
    const tags = tagState(repo);
    const result = run(repo, before, after, ...mode);
    assert.deepEqual(result.lines, expected, `${mode}: ${result.output}`);
    assert.equal(result.code, 1, result.output);
    assert.deepEqual(tagState(repo), tags);
  }
}

// The refusal lines, one [plugin, message] per problem, as the script prints them.
const problems = (...found) => [
  `tag-versions: ${found.length} problem(s)`,
  ...found.map(([plugin, message]) => `  plugins/${plugin}/plugin.meta.json: ${message}`),
];
const notSemver = (plugin, version) => [
  plugin,
  `${plugin} '${version}' is not an X.Y.Z version; write it as X.Y.Z in a new pull request`,
];
const notAbove = (plugin, version, previous) => [
  plugin,
  `${plugin} ${version} is not above the previous ${previous}; raise the version in a new pull request`,
];
const belowTag = (plugin, version, highest) => [
  plugin,
  `${plugin} ${version} is below the released tag ${plugin}/v${highest}; raise the version above ${highest} in a new pull request`,
];
const otherVersion = (plugin, version, held) => [
  plugin,
  `tag ${plugin}/v${version} holds version ${held}, not ${version}, and is not moved; raise the version in a new pull request`,
];
const noManifest = (plugin, version) => [
  plugin,
  `tag ${plugin}/v${version} has no readable plugin manifest and is not moved; raise the version in a new pull request`,
];
const notFetched = (plugin, version) => [
  plugin,
  `cannot fetch the commit of tag ${plugin}/v${version} from origin, so its version is not checked; check the tag on origin and run again`,
];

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

test('a later release tagged first does not stop the tag of an earlier one', () => {
  const repo = newRepo();
  const earlier = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
  const later = repo.change('feat: alpha again', { alpha: '1.2.0', beta: '2.0.0' });
  assertNamed(repo, earlier, later, ['tag alpha/v1.2.0'], [['--push']]);
  assertNamed(repo, repo.base, earlier, ['tag alpha/v1.1.0'], [['--push']]);
  assert.equal(commitOf(repo.work, 'alpha/v1.1.0'), earlier);
  assert.equal(commitOf(repo.origin, 'alpha/v1.1.0'), earlier);
});

test('a local tag that holds the same version is skipped where it is', () => {
  const repo = newRepo();
  const released = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
  repo.tag('alpha/v1.1.0', released);
  const head = repo.change('docs: later', { alpha: '1.1.0', beta: '2.0.0' });
  assertNamed(repo, repo.base, head, ['skip alpha/v1.1.0 (exists)']);
  assert.equal(commitOf(repo.work, 'alpha/v1.1.0'), released);
  assert.equal(commitOf(repo.origin, 'alpha/v1.1.0'), released);
});

for (const [held, manifest] of [
  ['another version', meta('alpha', '5.0.0')],
  ['no manifest', null],
]) {
  test(`the tag of an unchanged version is not checked: it holds ${held}`, () => {
    const repo = newRepo();
    git(repo.work, 'tag', 'alpha/v1.0.0', commitAside(repo, 'alpha', manifest));
    const head = repo.change('fix: beta', { alpha: '1.0.0', beta: '2.0.1' });
    assertNamed(repo, repo.base, head, ['tag beta/v2.0.1']);
  });
}

test('with no previous revision nothing else is read, even when origin cannot be', () => {
  const repo = newRepo();
  loseOrigin(repo);
  assertNamed(repo, NULL_SHA, repo.base, [`tag-versions: no previous revision at ${NULL_SHA}; nothing is tagged`]);
});

test('with no plugin before, nothing else is read, even when origin cannot be', () => {
  const repo = newRepo();
  const empty = git(repo.work, 'commit-tree', git(repo.work, 'mktree'), '-m', 'chore: empty');
  loseOrigin(repo);
  assertNamed(repo, empty, repo.base, [`tag-versions: no plugin at ${empty}; nothing is tagged`]);
});

/** beta is owed a tag, alpha has its own, gamma was never tagged; the range changes no version. */
function unchangedRange() {
  const repo = newRepo({ alpha: '1.0.0', beta: '2.0.0', gamma: '3.0.0' });
  repo.tag('alpha/v1.0.0', repo.base);
  repo.tag('beta/v1.0.0', repo.base);
  const before = repo.change('docs: one', { alpha: '1.0.0' });
  const head = repo.change('docs: two', { alpha: '1.0.0' });
  return { repo, before, head };
}

test('with no changed version an unreachable origin changes nothing without --push', () => {
  const { repo, before, head } = unchangedRange();
  loseOrigin(repo);
  assertNamed(repo, before, head, ['tag beta/v2.0.0'], [[]]);
});

test('with no changed version a shallow copy changes nothing without --push', () => {
  const { repo, before, head } = unchangedRange();
  const copy = shallowCopy(repo);
  git(copy.work, 'tag', 'alpha/v1.0.0', before);
  git(copy.work, 'tag', 'beta/v1.0.0', before);
  assertNamed(copy, before, head, ['tag beta/v2.0.0'], [[]]);
});

for (const [broken, manifest] of [
  ['is not JSON', 'not json'],
  ['has no version', '{"name":"alpha"}'],
]) {
  test(`a manifest that ${broken} is no plugin, and its changed neighbour is tagged`, () => {
    const repo = newRepo();
    changeManifest(repo, 'alpha', manifest);
    const head = repo.change('fix: beta', { beta: '2.0.1' });
    assertNamed(repo, repo.base, head, ['tag beta/v2.0.1']);
  });
}

test('a removed plugin tags nothing and is not a problem', () => {
  const repo = newRepo();
  repo.tag('alpha/v0.9.0', repo.base);
  git(repo.work, 'rm', '-q', '-r', 'plugins/alpha');
  const head = repo.change('feat: alpha leaves', { beta: '2.0.1' });
  assertNamed(repo, repo.base, head, ['tag beta/v2.0.1']);
});

test('a version changed and changed back within one range is unchanged', () => {
  const repo = newRepo({ alpha: '2.0.0', beta: '2.0.0' });
  repo.change('fix: alpha down', { alpha: '1.9.0', beta: '2.0.0' });
  const head = repo.change('revert: alpha back', { alpha: '2.0.0', beta: '2.0.0' });
  assertNamed(repo, repo.base, head, []);
});

test('a released revision that is not a commit is refused', () => {
  const repo = newRepo();
  assertRefused(repo, repo.base, NULL_SHA, [`tag-versions: ${NULL_SHA} is not a commit here`]);
});

test('only <plugin>/vX.Y.Z is a tag of a plugin', () => {
  const repo = newRepo();
  for (const tag of ['alpha-pro/v3.0.0', 'v3.0.0', 'release-2026-01-01', 'alpha/v3.0.0-rc.1', 'beta/v1.0.0-rc.1']) {
    repo.tag(tag, repo.base);
  }
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  assertNamed(repo, repo.base, head, ['tag alpha/v1.0.1']);
});

test('a higher patch tag outside the history does not stop the version on main', () => {
  const repo = newRepo();
  tagElsewhere(repo, 'alpha/v1.2.1', meta('alpha', '1.2.1'));
  const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
  assertNamed(repo, repo.base, head, ['tag alpha/v1.1.0']);
});

test('the catch-up of an unchanged version stays as it was when origin is read for a neighbour', () => {
  const repo = newRepo({ alpha: '1.0.0', beta: '2.0.0', gamma: '3.0.0' });
  repo.tag('alpha/v0.9.0', repo.base);
  tagOnOrigin(repo, 'alpha/v1.0.0', repo.base);
  tagOnOrigin(repo, 'gamma/v2.0.0', repo.base);
  const head = repo.change('fix: beta', { beta: '2.0.1' });
  assertNamed(repo, repo.base, head, ['tag alpha/v1.0.0', 'tag beta/v2.0.1'], [[]]);
  assertNamed(repo, repo.base, head, ['skip alpha/v1.0.0 (exists)', 'tag beta/v2.0.1'], [['--push']]);
});

test('an unchanged version between two tags of its plugin is not caught up', () => {
  const repo = newRepo();
  repo.tag('alpha/v0.9.0', repo.base);
  repo.tag('alpha/v1.1.0', repo.base);
  const head = repo.change('fix: beta', { alpha: '1.0.0', beta: '2.0.1' });
  assertNamed(repo, repo.base, head, ['tag beta/v2.0.1']);
});

/** A commit on a branch that changes alpha; main does not have it. */
function offMain() {
  const repo = newRepo();
  git(repo.work, 'checkout', '-q', '-b', 'topic');
  writePlugins(repo.work, { alpha: '1.0.1', beta: '2.0.0' });
  git(repo.work, 'add', '.');
  git(repo.work, 'commit', '-q', '-m', 'fix: on a branch');
  return { repo, head: git(repo.work, 'rev-parse', 'HEAD') };
}

test('--push off main says only that, and names no tag', () => {
  const { repo, head } = offMain();
  assertRefused(repo, repo.base, head, [`tag-versions: ${head} is not on main; nothing is tagged`], [['--push']]);
});

test('without --push a commit off main is not refused', () => {
  const { repo, head } = offMain();
  assertNamed(repo, repo.base, head, ['tag alpha/v1.0.1'], [[]]);
});

test('--push with no changed version and an unreachable origin cannot fetch main', () => {
  const repo = newRepo();
  const head = repo.change('docs: nothing moves', { alpha: '1.0.0', beta: '2.0.0' });
  loseOrigin(repo);
  assertRefused(repo, repo.base, head, ['tag-versions: cannot fetch origin/main'], [['--push']]);
});

test('a previous version that is not X.Y.Z is not compared', () => {
  const repo = newRepo({ alpha: '1.0', beta: '2.0.0' });
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  assertNamed(repo, repo.base, head, ['tag alpha/v1.0.1']);
});

test('the only plugin with an unreadable previous manifest: nothing is tagged', () => {
  const repo = newRepo({ alpha: '1.0.0' });
  const before = changeManifest(repo, 'alpha', 'not json');
  const head = repo.change('fix: alpha', { alpha: '1.0.1' });
  assertNamed(repo, before, head, [`tag-versions: no plugin at ${before}; nothing is tagged`]);
});

test('one of two plugins with an unreadable previous manifest is read as new', () => {
  const repo = newRepo();
  const before = changeManifest(repo, 'alpha', 'not json');
  const head = repo.change('fix: alpha', { alpha: '1.0.1' });
  assertNamed(repo, before, head, ['tag alpha/v1.0.1']);
});

test('a changed version is refused when the tags of origin cannot be read', () => {
  const repo = newRepo();
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  loseOrigin(repo);
  assertRefused(repo, repo.base, head, [
    'tag-versions: cannot read the tags of origin, so no version can be checked; nothing is tagged',
  ]);
});

test('a tag of the same version that only origin holds is skipped', () => {
  const repo = newRepo();
  const released = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
  tagOnOrigin(repo, 'alpha/v1.1.0', released);
  const head = repo.change('docs: later', { alpha: '1.1.0', beta: '2.0.0' });
  assertNamed(repo, repo.base, head, ['skip alpha/v1.1.0 (exists)']);
  assert.equal(repo.hasTag('alpha/v1.1.0'), false);
  assert.equal(commitOf(repo.origin, 'alpha/v1.1.0'), released);
});

for (const [kind, flags] of TAG_KINDS) {
  test(`${kind} tag of the same version on a commit this copy lacks is skipped`, () => {
    const repo = newRepo();
    const released = tagElsewhere(repo, 'alpha/v1.1.0', meta('alpha', '1.1.0'), ...flags);
    const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
    assertNamed(repo, repo.base, head, ['skip alpha/v1.1.0 (exists)']);
    assert.equal(repo.hasTag('alpha/v1.1.0'), false);
    assert.equal(commitOf(repo.origin, 'alpha/v1.1.0'), released);
  });
}

test('without --push no local tag is made, even where the copy is set to fetch all tags', () => {
  const repo = newRepo();
  git(repo.work, 'config', 'remote.origin.tagOpt', '--tags');
  tagElsewhere(repo, 'alpha/v1.1.0', meta('alpha', '1.1.0'));
  const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
  assertNamed(repo, repo.base, head, ['skip alpha/v1.1.0 (exists)'], [[]]);
  assert.equal(repo.hasTag('alpha/v1.1.0'), false);
});

for (const [kind, flags] of TAG_KINDS) {
  test(`${kind} tag of the same version that only this copy holds is skipped and not pushed`, () => {
    const repo = newRepo();
    const released = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
    git(repo.work, 'tag', ...flags, 'alpha/v1.1.0', released);
    const head = repo.change('docs: later', { alpha: '1.1.0', beta: '2.0.0' });
    assertNamed(repo, repo.base, head, ['skip alpha/v1.1.0 (exists)']);
    assert.equal(commitOf(repo.work, 'alpha/v1.1.0'), released);
    assert.equal(repo.remoteHasTag('alpha/v1.1.0'), false);
  });
}

test('every version that is not X.Y.Z is named in one run, changed or not', () => {
  const repo = newRepo({ alpha: '1.0.0', beta: '2.0' });
  const head = repo.change('fix: alpha', { alpha: '1.1', beta: '2.0' });
  assertRefused(repo, repo.base, head, problems(notSemver('alpha', '1.1'), notSemver('beta', '2.0')));
});

test('--push off main and a bad version are both named', () => {
  const { repo } = offMain();
  writePlugins(repo.work, { alpha: '1.0' });
  git(repo.work, 'commit', '-q', '-a', '-m', 'fix: a bad version');
  const head = git(repo.work, 'rev-parse', 'HEAD');
  assertRefused(
    repo,
    repo.base,
    head,
    [`tag-versions: ${head} is not on main; nothing is tagged`, ...problems(notSemver('alpha', '1.0'))],
    [['--push']],
  );
});

// alpha is good in every one of these, and beta stops the run.
for (const [reason, beta, arrange, expected] of [
  ['its version went down', '1.9.0', () => {}, notAbove('beta', '1.9.0', '2.0.0')],
  [
    'its version is below a released tag',
    '2.1.0',
    (repo) => repo.tag('beta/v3.0.0', repo.base),
    belowTag('beta', '2.1.0', '3.0.0'),
  ],
  [
    'its tag on origin holds another version',
    '2.1.0',
    (repo) => tagOnOrigin(repo, 'beta/v2.1.0', repo.base),
    otherVersion('beta', '2.1.0', '2.0.0'),
  ],
  [
    'its tag holds no manifest',
    '2.1.0',
    (repo) => tagElsewhere(repo, 'beta/v2.1.0', null),
    noManifest('beta', '2.1.0'),
  ],
  ['its version is not X.Y.Z', '2.1', () => {}, notSemver('beta', '2.1')],
]) {
  test(`a good plugin is not tagged beside one refused because ${reason}`, () => {
    const repo = newRepo();
    arrange(repo);
    const head = repo.change('feat: both', { alpha: '1.1.0', beta });
    assertRefused(repo, repo.base, head, problems(expected));
  });
}

test('the reasons of two plugins are named in one run', () => {
  const repo = newRepo({ alpha: '2.0.0', beta: '2.0.0' });
  repo.tag('beta/v3.0.0', repo.base);
  const head = repo.change('feat: both', { alpha: '1.9.0', beta: '2.1.0' });
  assertRefused(
    repo,
    repo.base,
    head,
    problems(notAbove('alpha', '1.9.0', '2.0.0'), belowTag('beta', '2.1.0', '3.0.0')),
  );
});

test('two reasons of one plugin are named in one run', () => {
  const repo = newRepo({ alpha: '2.0.0' });
  repo.tag('alpha/v2.0.0', repo.base);
  const head = repo.change('fix: alpha down', { alpha: '1.9.0' });
  assertRefused(
    repo,
    repo.base,
    head,
    problems(notAbove('alpha', '1.9.0', '2.0.0'), belowTag('alpha', '1.9.0', '2.0.0')),
  );
});

test('a higher tag that only origin holds refuses the version like a local one', () => {
  const repo = newRepo({ alpha: '1.9.0', beta: '2.0.0' });
  tagOnOrigin(repo, 'alpha/v2.0.0', repo.base);
  const head = repo.change('fix: alpha', { alpha: '1.9.1', beta: '2.0.0' });
  assertRefused(repo, repo.base, head, problems(belowTag('alpha', '1.9.1', '2.0.0')));
});

for (const [kind, flags] of TAG_KINDS) {
  test(`${kind} tag on a commit this copy lacks that holds another version is refused`, () => {
    const repo = newRepo();
    tagElsewhere(repo, 'alpha/v1.1.0', meta('alpha', '1.0.0'), ...flags);
    const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
    assertRefused(repo, repo.base, head, problems(otherVersion('alpha', '1.1.0', '1.0.0')));
  });
}

test('a tag name that differs between here and origin is judged by origin: another version there', () => {
  const repo = newRepo();
  const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
  git(repo.work, 'tag', 'alpha/v1.1.0', head);
  tagOnOrigin(repo, 'alpha/v1.1.0', repo.base);
  assertRefused(repo, repo.base, head, problems(otherVersion('alpha', '1.1.0', '1.0.0')));
});

test('a tag name that differs between here and origin is judged by origin: the same version there', () => {
  const repo = newRepo();
  const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
  git(repo.work, 'tag', 'alpha/v1.1.0', repo.base);
  tagOnOrigin(repo, 'alpha/v1.1.0', head);
  assertNamed(repo, repo.base, head, ['skip alpha/v1.1.0 (exists)']);
});

test('a version that went down is refused', () => {
  const repo = newRepo({ alpha: '2.0.0', beta: '2.0.0' });
  const head = repo.change('fix: alpha down', { alpha: '1.9.0', beta: '2.0.0' });
  assertRefused(repo, repo.base, head, problems(notAbove('alpha', '1.9.0', '2.0.0')));
  assert.equal(repo.hasTag('alpha/v1.9.0'), false);
  assert.equal(repo.remoteHasTag('alpha/v1.9.0'), false);
});

test('a version raised but still below a released tag is refused', () => {
  const repo = newRepo({ alpha: '1.9.0', beta: '2.0.0' });
  repo.tag('alpha/v2.0.0', repo.base);
  const head = repo.change('fix: alpha', { alpha: '1.9.1', beta: '2.0.0' });
  assertRefused(repo, repo.base, head, problems(belowTag('alpha', '1.9.1', '2.0.0')));
});

test('a new plugin below its own released tag is refused', () => {
  const repo = newRepo();
  repo.tag('gamma/v1.0.0', repo.base);
  const head = repo.change('feat: gamma', { gamma: '0.9.0' });
  assertRefused(repo, repo.base, head, problems(belowTag('gamma', '0.9.0', '1.0.0')));
});

test('the same number written another way is not above the previous one', () => {
  const repo = newRepo({ alpha: '1.0.1' });
  const head = repo.change('fix: alpha', { alpha: '1.00.1' });
  assertRefused(repo, repo.base, head, problems(notAbove('alpha', '1.00.1', '1.0.1')));
});

test('versions compare as numbers: 1.10.0 to 1.9.0 goes down', () => {
  const repo = newRepo({ alpha: '1.10.0' });
  const head = repo.change('fix: alpha', { alpha: '1.9.0' });
  assertRefused(repo, repo.base, head, problems(notAbove('alpha', '1.9.0', '1.10.0')));
});

test('versions compare as numbers: 1.9.0 to 1.10.0 goes up', () => {
  const repo = newRepo({ alpha: '1.9.0' });
  repo.tag('alpha/v1.9.0', repo.base);
  const head = repo.change('feat: alpha', { alpha: '1.10.0' });
  assertNamed(repo, repo.base, head, ['tag alpha/v1.10.0']);
});

test('a previous version that is not X.Y.Z does not hide a higher released tag', () => {
  const repo = newRepo({ alpha: '1.0', beta: '2.0.0' });
  repo.tag('alpha/v2.0.0', repo.base);
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  assertRefused(repo, repo.base, head, problems(belowTag('alpha', '1.0.1', '2.0.0')));
});

test('an unreadable previous manifest does not hide a higher released tag', () => {
  const repo = newRepo();
  repo.tag('alpha/v2.0.0', repo.base);
  const before = changeManifest(repo, 'alpha', 'not json');
  const head = repo.change('fix: alpha', { alpha: '1.0.1' });
  assertRefused(repo, before, head, problems(belowTag('alpha', '1.0.1', '2.0.0')));
});

test('a tag on the released commit itself is in its history', () => {
  const repo = newRepo();
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  repo.tag('alpha/v2.0.0', head);
  assertRefused(repo, repo.base, head, problems(belowTag('alpha', '1.0.1', '2.0.0')));
});

for (const [where, place] of [
  ['here', (repo) => git(repo.work, 'tag', '-a', '-m', 'note', 'alpha/v2.0.0', repo.base)],
  ['on origin', (repo) => tagOnOrigin(repo, 'alpha/v2.0.0', repo.base, '-a', '-m', 'note')],
]) {
  test(`an annotated tag ${where} only refuses a lower version`, () => {
    const repo = newRepo();
    place(repo);
    const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
    assertRefused(repo, repo.base, head, problems(belowTag('alpha', '1.0.1', '2.0.0')));
  });
}

test('the highest released tag is the one named, by number', () => {
  const repo = newRepo();
  repo.tag('alpha/v10.0.0', repo.base);
  repo.tag('alpha/v2.0.0', repo.base);
  const head = repo.change('fix: alpha', { alpha: '1.0.1', beta: '2.0.0' });
  assertRefused(repo, repo.base, head, problems(belowTag('alpha', '1.0.1', '10.0.0')));
});

for (const [kind, flags] of TAG_KINDS) {
  test(`${kind} tag that holds another version is refused and stays where it is`, () => {
    const repo = newRepo();
    git(repo.work, 'tag', ...flags, 'alpha/v1.1.0', repo.base);
    git(repo.work, 'push', '-q', 'origin', 'refs/tags/alpha/v1.1.0');
    const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
    assertRefused(repo, repo.base, head, problems(otherVersion('alpha', '1.1.0', '1.0.0')));
    assert.equal(commitOf(repo.work, 'alpha/v1.1.0'), repo.base);
    assert.equal(commitOf(repo.origin, 'alpha/v1.1.0'), repo.base);
  });
}

for (const [kind, flags] of TAG_KINDS) {
  test(`${kind} tag that only this copy holds with another version is refused`, () => {
    const repo = newRepo();
    git(repo.work, 'tag', ...flags, 'alpha/v1.1.0', repo.base);
    const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
    assertRefused(repo, repo.base, head, problems(otherVersion('alpha', '1.1.0', '1.0.0')));
  });
}

test('a tag that only this copy holds with no manifest file is refused', () => {
  const repo = newRepo();
  git(repo.work, 'tag', 'alpha/v1.1.0', commitAside(repo, 'alpha', null));
  const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
  assertRefused(repo, repo.base, head, problems(noManifest('alpha', '1.1.0')));
});

for (const [held, manifest] of [
  ['no manifest file', null],
  ['a manifest that is not JSON', 'not json'],
  ['a manifest without a version', '{"name":"alpha"}'],
  ['a manifest that is null', 'null'],
  ['a manifest whose version is a number', '{"name":"alpha","version":1}'],
]) {
  test(`a tag that holds ${held} is refused`, () => {
    const repo = newRepo();
    tagElsewhere(repo, 'alpha/v1.1.0', manifest);
    const head = repo.change('feat: alpha', { alpha: '1.1.0', beta: '2.0.0' });
    assertRefused(repo, repo.base, head, problems(noManifest('alpha', '1.1.0')));
  });
}

test('a tag commit that cannot be fetched is one problem among those of the other plugins', () => {
  const repo = newRepo();
  const sha = tagElsewhere(repo, 'alpha/v1.1.0', '{"version":"1.1.0","note":"only on the tag"}');
  const tree = git(repo.origin, 'rev-parse', `${sha}^{tree}`);
  rmSync(path.join(repo.origin, 'objects', tree.slice(0, 2), tree.slice(2)));
  const head = repo.change('feat: both', { alpha: '1.1.0', beta: '1.9.0' });
  assertRefused(
    repo,
    repo.base,
    head,
    problems(notFetched('alpha', '1.1.0'), notAbove('beta', '1.9.0', '2.0.0')),
  );
});

test('a changed version is refused in a copy without the full history', () => {
  const repo = newRepo();
  const before = repo.change('docs: one', { alpha: '1.0.0' });
  const head = repo.change('fix: alpha', { alpha: '1.0.1' });
  assertRefused(shallowCopy(repo), before, head, [
    'tag-versions: the history is shallow, so the released tags cannot be checked; fetch the full history (git fetch --unshallow) and run again',
  ]);
});
