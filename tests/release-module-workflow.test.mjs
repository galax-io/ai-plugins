import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// What .github/workflows/release-module.yml promises (BCKLG-1297): a pushed `<plugin>/vX.Y.Z` tag publishes a GitHub
// Release of that plugin with git-cliff's notes of the plugin's own directory, a tag that is off main and the release
// branch of its plugin or whose version differs from `plugin.meta.json` is refused, and a plugin release is never the
// latest one. Hermetic: the steps run as written in the workflow against a local repository.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'release-module.yml');

function workflow() {
  assert.ok(existsSync(WORKFLOW), '.github/workflows/release-module.yml exists');
  return readFileSync(WORKFLOW, 'utf8');
}

/** The script of the `run: |` block of a step, unindented. */
function stepScript(name) {
  const lines = workflow().split('\n');
  const at = lines.findIndex((line) => line.includes(`- name: ${name}`));
  assert.notEqual(at, -1, `step "${name}" is in the workflow`);
  const script = [];
  let inRun = false;
  for (const line of lines.slice(at + 1)) {
    if (/^ {6}- name:/.test(line)) break;
    if (!inRun) {
      if (/^ {8}run: \|/.test(line)) inRun = true;
      continue;
    }
    script.push(line.replace(/^ {10}/, ''));
  }
  assert.ok(script.length > 0, `step "${name}" has a script`);
  return script.join('\n');
}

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
const git = (cwd, ...args) =>
  execFileSync('git', [...GIT_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gpk-release-module-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePlugin(work, name, version) {
  mkdirSync(path.join(work, 'plugins', name), { recursive: true });
  writeFileSync(
    path.join(work, 'plugins', name, 'plugin.meta.json'),
    `${JSON.stringify({ name, version })}\n`,
  );
}

/**
 * main holds two plugins: alpha at 1.0.0 (tag alpha/v1.0.0), then a change of beta, then alpha 1.1.0 (tag alpha/v1.1.0)
 * with a fix inside alpha and a fix inside beta between them; alpha/v1.0.1 sits on release/alpha/1.0 off an older line.
 */
function fixture() {
  const dir = tempDir();
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'init', '-q', '-b', 'main', work);
  git(work, 'remote', 'add', 'origin', origin);
  // The last section of cliff.toml, [remote.github], asks the API: the fixtures have no network, so it is cut out.
  writeFileSync(
    path.join(work, 'cliff.toml'),
    readFileSync(path.join(ROOT, 'cliff.toml'), 'utf8').replace(/^\[remote\.github\][\s\S]*$/m, ''),
  );
  writePlugin(work, 'alpha', '1.0.0');
  writePlugin(work, 'beta', '2.0.0');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'feat: base');
  git(work, 'tag', 'alpha/v1.0.0');
  writeFileSync(path.join(work, 'plugins', 'beta', 'note.md'), 'beta\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'fix: a fix inside beta\n\nRefs: BCKLG-2');
  writeFileSync(path.join(work, 'plugins', 'alpha', 'note.md'), 'alpha\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'fix: a fix inside alpha\n\nRefs: BCKLG-1');
  writePlugin(work, 'alpha', '1.1.0');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'feat: alpha 1.1.0');
  git(work, 'tag', 'alpha/v1.1.0');
  git(work, 'push', '-q', 'origin', 'main', '--tags');
  git(work, 'branch', 'release/alpha/1.0', 'alpha/v1.0.0');
  git(work, 'checkout', '-q', 'release/alpha/1.0');
  writePlugin(work, 'alpha', '1.0.1');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'fix: patch of the old line');
  git(work, 'tag', 'alpha/v1.0.1');
  git(work, 'push', '-q', 'origin', 'release/alpha/1.0', '--tags');
  git(work, 'checkout', '-q', '-b', 'stray', 'alpha/v1.0.1');
  writePlugin(work, 'alpha', '1.0.2');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'fix: off the branches');
  git(work, 'tag', 'alpha/v1.0.2');
  git(work, 'push', '-q', 'origin', 'refs/tags/alpha/v1.0.2');
  git(work, 'checkout', '-q', 'main');
  // a tag whose version the manifest does not name, on a commit of its own: two tags of one plugin on a commit are not
  // what a merge makes, and git-cliff would name the release after the higher one
  writeFileSync(path.join(work, 'plugins', 'beta', 'later.md'), 'later\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'docs: later');
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'tag', 'alpha/v9.9.9');
  git(work, 'push', '-q', 'origin', 'refs/tags/alpha/v9.9.9');
  return { dir, work };
}

/** Runs a step of the workflow on a tag; the notes of a step are in `$RUNNER_TEMP/notes.md`. */
function runStep(repo, name, tag, env = {}) {
  const script = path.join(repo.dir, `${name.replace(/\W+/g, '-')}.sh`);
  writeFileSync(script, stepScript(name));
  const temp = path.join(repo.dir, 'tmp');
  mkdirSync(temp, { recursive: true });
  git(repo.work, 'checkout', '-q', '--detach', `refs/tags/${tag}`);
  const result = spawnSync('bash', [script], {
    cwd: repo.work,
    encoding: 'utf8',
    env: {
      ...process.env,
      TAG: tag,
      RUNNER_TEMP: temp,
      GITHUB_REPOSITORY: 'galax-io/example',
      ...env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, temp };
}

const NAME = 'Validate the tag name';
const PLACE = 'Validate the tag placement and the version of the plugin';
const NOTES = 'Generate the release notes';
const CREATE = 'Create the GitHub release';

test('a pushed <plugin>/vX.Y.Z tag starts it, and it can be started by hand', () => {
  const text = workflow();
  assert.match(text, /^ {4}tags: \['\*\/v\[0-9\]\*\.\[0-9\]\*\.\[0-9\]\*'\]$/m);
  assert.match(text, /^ {2}workflow_dispatch:/m);
  assert.match(text, /inputs\.tag \|\| github\.ref_name/);
});

test('the default token only reads, the release job alone may write and read pull requests, and no pull request step runs here', () => {
  const text = workflow();
  assert.match(text, /^permissions:\n {2}contents: read$/m);
  assert.match(text, /^ {6}contents: write$/m);
  assert.match(
    text,
    /^ {6}pull-requests: read$/m,
    'git-cliff asks the API for the pull request of each change',
  );
  assert.doesNotMatch(text, /^\s+(issues|packages|id-token|actions|checks|deployments):/m);
  assert.match(
    text,
    /GITHUB_TOKEN: \$\{\{ github\.token \}\}/,
    'git-cliff gets the token of the run',
  );
  assert.doesNotMatch(text, /git-cliff .*--offline/);
  assert.doesNotMatch(text, /pull_request/);
  assert.doesNotMatch(
    text,
    /^\s+uses: (?!actions\/checkout@)/m,
    'no third-party action makes the release',
  );
});

test('git-cliff is pinned and checksum-verified', () => {
  assert.match(workflow(), /GIT_CLIFF_SHA512/);
});

test('the name of a tag is checked before a ref of it is fetched', () => {
  for (const bad of [
    'alpha',
    'v1.2.3',
    'alpha/v1.2',
    'a/b/v1.0.0',
    'Alpha/v1.0.0',
    'alpha/v1.0.0-rc1',
  ]) {
    const repo = fixture();
    const result = spawnSync('bash', ['-c', stepScript(NAME)], {
      cwd: repo.work,
      encoding: 'utf8',
      env: { ...process.env, TAG: bad },
    });
    assert.notEqual(result.status, 0, `${bad} is refused by its name`);
  }
  const repo = fixture();
  const ok = spawnSync('bash', ['-c', stepScript(NAME)], {
    cwd: repo.work,
    encoding: 'utf8',
    env: { ...process.env, TAG: 'alpha/v1.1.0' },
  });
  assert.equal(ok.status, 0, ok.stderr);
});

test('a tag on main whose version is the plugin version is placed', () => {
  const repo = fixture();
  const result = runStep(repo, PLACE, 'alpha/v1.1.0');
  assert.equal(result.code, 0, result.output);
});

test('a patch on release/<plugin>/X.Y is placed', () => {
  const repo = fixture();
  const result = runStep(repo, PLACE, 'alpha/v1.0.1');
  assert.equal(result.code, 0, result.output);
});

test('a tag on neither main nor the release branch of its plugin is refused', () => {
  const repo = fixture();
  const result = runStep(repo, PLACE, 'alpha/v1.0.2');
  assert.notEqual(result.code, 0, result.output);
});

test('a tag whose version differs from plugin.meta.json is refused', () => {
  const repo = fixture();
  const result = runStep(repo, PLACE, 'alpha/v9.9.9');
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /plugin\.meta\.json says/);
});

test('a tag of a plugin that does not exist is refused', () => {
  const repo = fixture();
  git(repo.work, 'tag', 'ghost/v1.0.0', 'main');
  const result = runStep(repo, PLACE, 'ghost/v1.0.0');
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /there is no plugin ghost/);
});

const hasCliff = spawnSync('git-cliff', ['--version'], { encoding: 'utf8' }).status === 0;

test(
  'the notes of a plugin tag are of its own directory since its previous tag',
  { skip: !hasCliff && 'git-cliff is not installed' },
  () => {
    const repo = fixture();
    const result = runStep(repo, NOTES, 'alpha/v1.1.0');
    assert.equal(result.code, 0, result.output);
    const notes = readFileSync(path.join(result.temp, 'notes.md'), 'utf8');
    assert.match(notes, /^# alpha 1\.1\.0$/m, 'the notes name the plugin and its version');
    assert.match(notes, /a fix inside alpha/i);
    assert.doesNotMatch(
      notes,
      /BCKLG|galaxio-sdlc-backlog/,
      'the notes name no task of the backlog',
    );
    assert.doesNotMatch(notes, /a fix inside beta/i, 'a change of another plugin is not in them');
    assert.match(
      notes,
      /compare\/alpha\/v1\.0\.0\.\.\.alpha\/v1\.1\.0/,
      'a link from the previous tag of the plugin',
    );
  },
);

test(
  'the notes of a patch name the patch and start at the tag of its own line',
  { skip: !hasCliff && 'git-cliff is not installed' },
  () => {
    const repo = fixture();
    const result = runStep(repo, NOTES, 'alpha/v1.0.1');
    assert.equal(result.code, 0, result.output);
    const notes = readFileSync(path.join(result.temp, 'notes.md'), 'utf8');
    assert.match(notes, /^# alpha 1\.0\.1$/m);
    assert.match(notes, /patch of the old line/i);
    assert.match(notes, /compare\/alpha\/v1\.0\.0\.\.\.alpha\/v1\.0\.1/);
  },
);

test(
  'the notes of the first tag of a plugin have no link',
  { skip: !hasCliff && 'git-cliff is not installed' },
  () => {
    const repo = fixture();
    const result = runStep(repo, NOTES, 'alpha/v1.0.0');
    assert.equal(result.code, 0, result.output);
    const notes = readFileSync(path.join(result.temp, 'notes.md'), 'utf8');
    assert.doesNotMatch(notes, /compare\//);
    assert.match(notes, /^# alpha 1\.0\.0$/m);
  },
);

test('the release is created, or edited when it exists, and is never the latest one', () => {
  const repo = fixture();
  const bin = path.join(repo.dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = path.join(repo.dir, 'gh.log');
  const exists = path.join(repo.dir, 'exists');
  writeFileSync(
    path.join(bin, 'gh'),
    `#!/usr/bin/env bash\necho "gh $*" >>"${log}"\nif [ "$1 $2" = "release view" ]; then [ -f "${exists}" ]; exit; fi\n`,
    { mode: 0o755 },
  );
  const env = { PATH: `${bin}:${process.env.PATH}` };
  writeFileSync(path.join(repo.dir, 'tmp-notes'), 'notes\n');
  const create = runStep(repo, CREATE, 'alpha/v1.1.0', env);
  assert.equal(create.code, 0, create.output);
  assert.match(
    readFileSync(log, 'utf8'),
    /release create alpha\/v1\.1\.0 --verify-tag --title alpha\/v1\.1\.0 --notes-file .*notes\.md --latest=false/,
  );
  writeFileSync(exists, '');
  rmSync(log);
  const edit = runStep(repo, CREATE, 'alpha/v1.1.0', env);
  assert.equal(edit.code, 0, edit.output);
  assert.match(
    readFileSync(log, 'utf8'),
    /release edit alpha\/v1\.1\.0 --title alpha\/v1\.1\.0 --notes-file .*notes\.md --latest=false/,
  );
});
