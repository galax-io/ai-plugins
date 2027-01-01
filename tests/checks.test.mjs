import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareSemver } from '../scripts/lib/semver.mjs';
import { parseFrontmatter } from '../scripts/lib/frontmatter.mjs';
import { assertSupportedSchema, loadSchema, validate } from '../scripts/lib/schema.mjs';
import { linkPathVariants, linkTargets, stripNonProse } from '../scripts/lib/markdown.mjs';
import { findSecrets, looksLikeCredential } from '../scripts/lib/secrets.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.resolve(HERE, '..', 'scripts');
const fixture = (name) => path.join(HERE, 'fixtures', name);

function runScript(script, root, ...extra) {
  try {
    const stdout = execFileSync('node', [path.join(SCRIPTS, script), '--root', root, ...extra], {
      encoding: 'utf8',
    });
    return { code: 0, output: stdout };
  } catch (error) {
    return { code: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

/** A throwaway copy, so tests that mutate a tree never touch the committed fixtures. */
function copyFixture(name) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gpk-'));
  cpSync(fixture(name), dir, { recursive: true });
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Runs check-security on a tree whose only file is a plugin's `.mcp.json` holding `config`.
 * `messages` is what it reported about that file; the exit code is asserted to agree with it.
 */
function checkConfig(config) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gpk-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'plugins', 'demo'), { recursive: true });
  writeFileSync(path.join(root, 'plugins', 'demo', '.mcp.json'), JSON.stringify(config));

  const { code, output } = runScript('check-security.mjs', root);
  const prefix = '  plugins/demo/.mcp.json: ';
  const messages = output
    .split('\n')
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
  if (messages.length > 0) {
    assert.equal(code, 1, output);
  } else {
    assert.equal(code, 0, output);
    assert.match(output, /check-security: ok/);
  }
  return { code, output, messages };
}

/** The message for a literal held by `name`: `"key"`, or `"key"[index]` for an array element. */
const literalValue = (name) =>
  `${name} holds a literal value — use a \${VAR} placeholder and let the user supply it`;

/**
 * Runs check-security on a throwaway tree. `entries` maps a path below its root to the content of a
 * file or, as `{ link }`, to the target of a symbolic link. With `git` the tree is a work copy, and
 * the `tracked` paths are added to its index even when ignored. With `viaLink` the check is given
 * the tree as a symbolic link to it. `problems` is every reported line; the exit code and the
 * summary are asserted to agree with it, and no part of `LITERAL` to be printed.
 */
function checkTree(entries, { git = false, tracked = [], viaLink = false } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gpk-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(entries)) {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === 'string') writeFileSync(file, content);
    else symlinkSync(content.link, file);
  }
  if (git) {
    const inRoot = (...args) => execFileSync('git', args, { cwd: root });
    inRoot('init', '-q');
    inRoot('config', 'core.quotePath', 'true');
    inRoot('config', 'core.excludesFile', '/dev/null');
    if (tracked.length > 0) inRoot('add', '-f', '--', ...tracked);
  }

  let checked = root;
  if (viaLink) {
    checked = `${root}-link`;
    symlinkSync(root, checked);
    test.after(() => rmSync(checked, { force: true }));
  }

  const { code, output } = runScript('check-security.mjs', checked);
  assert.doesNotMatch(output, /synth/);
  const problems = output
    .split('\n')
    .filter((line) => line.startsWith('  '))
    .map((line) => line.slice(2));
  if (problems.length > 0) {
    assert.equal(code, 1, output);
    assert.ok(output.includes(`check-security: ${problems.length} problem(s)`), output);
  } else {
    assert.equal(code, 0, output);
    assert.match(output, /check-security: ok/);
  }
  return { code, output, problems };
}

/** A server config whose `env` holds `value` under `API_KEY`. */
const serverConfig = (value) =>
  JSON.stringify({ mcpServers: { demo: { command: 'npx', env: { API_KEY: value } } } });
const LITERAL = 'synthetic-literal';
/** A `plugin.meta.json` declaring `components`. */
const declaring = (components) => JSON.stringify({ components });
/** A config that does not parse, holding no literal: the parse error quotes the text it rejects. */
const NOT_JSON = '// servers\n{}\n';
/** The report line of the literal under `API_KEY` in `file`. */
const literalIn = (file) => `${file}: ${literalValue('"API_KEY"')}`;
const COMPONENT_KEYS = ['mcpServers', 'hooks'];
/** The report line about the path `value` that `plugins/demo` declares under `components.<key>`. */
const aboutPath = (key, value, problem) =>
  `plugins/demo/plugin.meta.json: components.${key} "${value}" ${problem}`;
const escapes = (key, value) =>
  aboutPath(key, value, 'escapes the plugin directory — point it at a file inside the plugin');
const missing = (key, value) =>
  aboutPath(key, value, `points at missing file — create it or set components.${key} to null`);
const directory = (key, value) =>
  aboutPath(key, value, 'is a directory — point it at the config file itself');
const notChecked = (key, value) =>
  aboutPath(
    key,
    value,
    'is not checked: the file is in node_modules, ignored by git or outside the plugin — ' +
      'declare a file of the plugin that git does not ignore',
  );

test('valid fixture passes every check', () => {
  for (const script of [
    'sync-manifests.mjs',
    'check-portability.mjs',
    'check-links.mjs',
    'check-security.mjs',
  ]) {
    const args = script === 'sync-manifests.mjs' ? ['--check'] : [];
    const result = runScript(script, fixture('valid'), ...args);
    assert.equal(result.code, 0, `${script} failed:\n${result.output}`);
  }
});

test('marketplace plugin sources are paths Claude Code accepts', () => {
  // `source: "<name>"` passes every check in this repo and then fails at install
  // time with "plugins.0.source: Invalid input". Only a ./-relative path resolves.
  const catalog = JSON.parse(
    readFileSync(path.join(fixture('valid'), '.claude-plugin', 'marketplace.json'), 'utf8'),
  );
  for (const plugin of catalog.plugins) {
    assert.equal(
      plugin.source,
      `./plugins/${plugin.name}`,
      `plugin "${plugin.name}" has source "${plugin.source}"; Claude Code needs a ./-relative path`,
    );
  }
});

test('schema violations are reported with a path, not as a TypeError', () => {
  const result = runScript('sync-manifests.mjs', fixture('invalid-meta'), '--check');
  assert.equal(result.code, 1);
  assert.match(result.output, /plugins\/broken-plugin\/plugin\.meta\.json/);
  assert.match(result.output, /unknown property "keyword"/);
  assert.match(result.output, /missing required property "components"/);
  assert.match(result.output, /version/);
  assert.doesNotMatch(result.output, /Cannot destructure/);
});

test('a hand-edited generated manifest is caught as drift', () => {
  const root = copyFixture('valid');
  const generated = path.join(root, 'plugins/demo-plugin/.claude-plugin/plugin.json');

  assert.equal(runScript('sync-manifests.mjs', root, '--check').code, 0);

  appendFileSync(generated, '\n');
  let result = runScript('sync-manifests.mjs', root, '--check');
  assert.equal(result.code, 1);
  assert.match(result.output, /generated file is out of date/);

  rmSync(generated);
  result = runScript('sync-manifests.mjs', root, '--check');
  assert.equal(result.code, 1);
  assert.match(result.output, /generated file is missing/);
});

test('non-portable frontmatter is rejected and the owning agent is named', () => {
  const result = runScript('check-portability.mjs', fixture('invalid-frontmatter'));
  assert.equal(result.code, 1);
  assert.match(result.output, /allowed-tools/);
  assert.match(result.output, /Claude Code/);
  assert.match(result.output, /folded-skill.*block or empty value/s);
});

test('an unquoted colon is rejected with the fix, not measured as if it loaded', () => {
  // The case that shipped: seven SKILL.md files passed every gate in this repo
  // and `claude plugin validate --strict` rejected all seven.
  const result = runScript('check-portability.mjs', fixture('invalid-frontmatter'));
  assert.equal(result.code, 1);

  const reported = result.output.split('\n').filter((line) => line.includes('colon-skill'));
  assert.equal(reported.length, 1, `one line, one error:\n${reported.join('\n')}`);
  assert.match(reported[0], /skills\/colon-skill\/SKILL\.md/, 'the file must be named');
  assert.match(reported[0], /frontmatter line 3: an unquoted value cannot contain ": "/);
  assert.match(reported[0], /loads with no metadata/, 'the consequence must be stated');
  assert.match(reported[0], /Quote it: description: '\.\.\.'/, 'the fix must be spelled out');
});

test('skills on disk are gated even when components.skills is undeclared', () => {
  const result = runScript('check-portability.mjs', fixture('undeclared-skills'));
  assert.equal(result.code, 1);
  assert.match(result.output, /components\.skills is not declared/);
  assert.match(result.output, /frontmatter key "model"/);
});

/** Writes a minimal valid or custom skill under `<pluginDir>/<relDir>/<name>/SKILL.md`. */
function writeSkill(pluginDir, relDir, name, frontmatter, body = 'Body.') {
  const skillDir = path.join(pluginDir, relDir, name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(path.join(skillDir, 'SKILL.md'), `---\n${frontmatter}\n---\n\n${body}\n`);
  return skillDir;
}

/** Copies the valid fixture and redirects `demo-plugin` to `components.skills: "./alt-skills/"`. */
function withAltSkills() {
  const root = copyFixture('valid');
  const pluginDir = path.join(root, 'plugins', 'demo-plugin');
  const metaPath = path.join(pluginDir, 'plugin.meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  meta.components.skills = './alt-skills/';
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  return { root, pluginDir };
}

test('conventional skills/ is still gated when components.skills points elsewhere', () => {
  const { root, pluginDir } = withAltSkills();
  writeSkill(pluginDir, 'alt-skills', 'public-skill', 'name: public-skill\ndescription: Public.');
  writeSkill(
    pluginDir,
    'skills',
    'hidden-skill',
    'name: hidden-skill\ndescription: Hidden.\nmodel: sonnet',
  );

  const result = runScript('check-portability.mjs', root);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /skills\/hidden-skill\/SKILL\.md: frontmatter key "model"/);
});

test('check-portability sums description budget and rejects duplicate names across skill directories', () => {
  const { root, pluginDir } = withAltSkills();
  rmSync(path.join(pluginDir, 'skills', 'demo-skill'), { recursive: true, force: true });
  const longDesc = `A${'x'.repeat(799)}`;
  for (const name of ['alt-one', 'alt-two', 'alt-three']) {
    writeSkill(pluginDir, 'alt-skills', name, `name: ${name}\ndescription: ${longDesc}`);
  }
  for (const name of ['default-one', 'default-two', 'default-three']) {
    writeSkill(pluginDir, 'skills', name, `name: ${name}\ndescription: ${longDesc}`);
  }

  const budgetResult = runScript('check-portability.mjs', root);
  assert.equal(budgetResult.code, 1, budgetResult.output);
  assert.match(budgetResult.output, /skill descriptions total 4800 chars, over the 4000 budget/);

  const dup = withAltSkills();
  writeSkill(dup.pluginDir, 'alt-skills', 'shared-skill', 'name: shared-skill\ndescription: Alt.');
  writeSkill(
    dup.pluginDir,
    'skills',
    'shared-skill',
    'name: shared-skill\ndescription: Default.\nmodel: sonnet',
  );

  const dupResult = runScript('check-portability.mjs', dup.root);
  assert.equal(dupResult.code, 1, dupResult.output);
  assert.match(dupResult.output, /skills\/shared-skill: duplicate skill name "shared-skill"/);
  assert.match(dupResult.output, /skills\/shared-skill\/SKILL\.md: frontmatter key "model"/);
});

test('empty declared components.skills fails even when conventional skills/ is populated', () => {
  const { root, pluginDir } = withAltSkills();
  mkdirSync(path.join(pluginDir, 'alt-skills'), { recursive: true });
  writeSkill(pluginDir, 'skills', 'default-skill', 'name: default-skill\ndescription: Default.');

  const result = runScript('check-portability.mjs', root);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /alt-skills: components\.skills is set but no skills are present/);
});

test('sync-manifests rejects duplicate skill names across declared and conventional directories', () => {
  const within = withAltSkills();
  writeSkill(
    within.pluginDir,
    'alt-skills',
    'shared-skill',
    'name: shared-skill\ndescription: Alt.',
  );
  writeSkill(
    within.pluginDir,
    'skills',
    'shared-skill',
    'name: shared-skill\ndescription: Default.',
  );

  const withinResult = runScript('sync-manifests.mjs', within.root, '--check');
  assert.equal(withinResult.code, 1, withinResult.output);
  assert.match(
    withinResult.output,
    /plugins\/demo-plugin\/skills\/shared-skill: skill name "shared-skill" is duplicated in plugin "demo-plugin"/,
  );

  const across = withAltSkills();
  writeSkill(across.pluginDir, 'alt-skills', 'alt-only', 'name: alt-only\ndescription: Alt.');
  writeSkill(
    across.pluginDir,
    'skills',
    'hidden-shared',
    'name: hidden-shared\ndescription: Hidden.',
  );
  const otherDir = path.join(across.root, 'plugins', 'other-plugin');
  mkdirSync(otherDir, { recursive: true });
  const otherMeta = JSON.parse(readFileSync(path.join(across.pluginDir, 'plugin.meta.json'), 'utf8'));
  otherMeta.name = 'other-plugin';
  otherMeta.components.skills = './skills/';
  writeFileSync(path.join(otherDir, 'plugin.meta.json'), `${JSON.stringify(otherMeta, null, 2)}\n`);
  writeSkill(otherDir, 'skills', 'hidden-shared', 'name: hidden-shared\ndescription: Other.');

  const acrossResult = runScript('sync-manifests.mjs', across.root, '--check');
  assert.equal(acrossResult.code, 1, acrossResult.output);
  assert.match(
    acrossResult.output,
    /plugins\/other-plugin\/skills\/hidden-shared: skill name "hidden-shared" already used by plugin "demo-plugin"/,
  );
});

test('check-links checks reachability in both declared components.skills and conventional skills/', () => {
  const { root, pluginDir } = withAltSkills();
  const altSkill = writeSkill(
    pluginDir,
    'alt-skills',
    'alt-skill',
    'name: alt-skill\ndescription: Alt.',
  );
  mkdirSync(path.join(altSkill, 'references'), { recursive: true });
  writeFileSync(path.join(altSkill, 'references', 'orphan.md'), '# Alt orphan\n');

  const defaultSkill = writeSkill(
    pluginDir,
    'skills',
    'hidden-skill',
    'name: hidden-skill\ndescription: Hidden.',
  );
  mkdirSync(path.join(defaultSkill, 'references'), { recursive: true });
  writeFileSync(path.join(defaultSkill, 'references', 'orphan.md'), '# Default orphan\n');

  const result = runScript('check-links.mjs', root);
  assert.equal(result.code, 1, result.output);
  assert.match(
    result.output,
    /alt-skills\/alt-skill\/references\/orphan\.md: no link from SKILL\.md reaches this file/,
  );
  assert.match(
    result.output,
    /skills\/hidden-skill\/references\/orphan\.md: no link from SKILL\.md reaches this file/,
  );

  writeFileSync(path.join(pluginDir, 'plugin.meta.json'), '{not valid json');
  const unreadable = runScript('check-links.mjs', root);
  assert.equal(unreadable.code, 1, unreadable.output);
  assert.match(
    unreadable.output,
    /skills\/hidden-skill\/references\/orphan\.md: no link from SKILL\.md reaches this file/,
  );
  assert.doesNotMatch(unreadable.output, /SyntaxError|Unexpected token/);
});

test('check-portability does not claim components.skills is undeclared when it is non-string', () => {
  for (const badValue of [42, ['./alt-skills/']]) {
    const root = copyFixture('valid');
    const pluginDir = path.join(root, 'plugins', 'demo-plugin');
    const metaPath = path.join(pluginDir, 'plugin.meta.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    meta.components.skills = badValue;
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
    writeSkill(
      pluginDir,
      'skills',
      'hidden-skill',
      'name: hidden-skill\ndescription: Hidden.\nmodel: sonnet',
    );

    const result = runScript('check-portability.mjs', root);
    assert.equal(result.code, 1, result.output);
    assert.doesNotMatch(result.output, /components\.skills is not declared/);
    assert.match(result.output, /skills\/hidden-skill\/SKILL\.md: frontmatter key "model"/);
  }
});

test('empty string components.skills with populated skills/ is reported as not declared', () => {
  const root = copyFixture('valid');
  const metaPath = path.join(root, 'plugins', 'demo-plugin', 'plugin.meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  meta.components.skills = '';
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

  const result = runScript('check-portability.mjs', root);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /skills\/ exists on disk but components\.skills is not declared/);
});

test('symlinked skills pointing to components.skills is not double-counted', () => {
  const { root, pluginDir } = withAltSkills();
  rmSync(path.join(pluginDir, 'skills'), { recursive: true, force: true });
  const longDesc = `A${'x'.repeat(799)}`;
  for (const name of ['alt-one', 'alt-two', 'alt-three']) {
    writeSkill(pluginDir, 'alt-skills', name, `name: ${name}\ndescription: ${longDesc}`);
  }
  symlinkSync('alt-skills', path.join(pluginDir, 'skills'));

  const portability = runScript('check-portability.mjs', root);
  assert.equal(portability.code, 0, portability.output);

  const sync = runScript('sync-manifests.mjs', root, '--check');
  assert.doesNotMatch(sync.output, /duplicated|already used/);
});

test('one malformed manifest names its plugin and does not abort the run', () => {
  const result = runScript('check-portability.mjs', fixture('invalid-json'));
  assert.equal(result.code, 1);
  assert.match(result.output, /plugins\/aaa-broken\/plugin\.meta\.json: not valid JSON/);
  assert.match(result.output, /wrong-name/, 'the plugin sorted after it must still be checked');
});

test('a bundled file no link reaches is reported; reachability is transitive and skill-local', () => {
  const result = runScript('check-links.mjs', fixture('orphan-reference'));
  assert.equal(result.code, 1);
  assert.match(result.output, /references\/orphan\.md: no link from SKILL\.md reaches this file/);
  assert.doesNotMatch(result.output, /linked\.md/, 'the directly linked reference is reachable');
  assert.doesNotMatch(result.output, /deep\.md/, 'a reference linked from a reference is reachable');
  // The fixture's own README links the orphan from outside the skill. Following
  // that would launder every file the repository mentions into the reachable set.
  assert.match(result.output, /1 problem/, 'a link from outside the skill must not count');
});

/**
 * Runs check-links on a skill whose SKILL.md body is `body` and that bundles `files` (path -> content).
 * `unreachable` is the bundled files it reported as reached by no link, relative to the skill.
 */
function checkSkillLinks(body, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gpk-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  const skill = path.join(root, 'plugins', 'demo', 'skills', 'demo-skill');
  const tree = { 'SKILL.md': `---\nname: demo-skill\ndescription: Demo.\n---\n\n${body}\n`, ...files };
  for (const [name, content] of Object.entries(tree)) {
    mkdirSync(path.dirname(path.join(skill, name)), { recursive: true });
    writeFileSync(path.join(skill, name), content);
  }
  writeFileSync(path.join(root, 'plugins', 'demo', 'plugin.meta.json'), '{"name":"demo","version":"1.0.0"}');

  const { code, output } = runScript('check-links.mjs', root);
  const unreachable = [...output.matchAll(/demo-skill\/(\S+): no link from SKILL\.md reaches this file/g)].map((m) => m[1]);
  return { code, output, unreachable };
}

test('a link to a directory reaches every file in it, nested ones too, and nothing beside it', () => {
  const files = {
    'references/one.md': '# One\n',
    'references/deep/two.md': '# Two\n',
    'references/deep/data.json': '{}\n',
  };
  const linked = checkSkillLinks('See the [references](references/) folder.', files);
  assert.equal(linked.code, 0, linked.output);

  const stray = checkSkillLinks('See the [references](references/) folder.', {
    ...files,
    'extra/stray.md': '# Stray\n',
  });
  assert.equal(stray.code, 1, stray.output);
  assert.deepEqual(stray.unreachable, ['extra/stray.md']);
});

test('the links of the Markdown files in a linked directory are followed like those of a linked file', () => {
  const files = {
    'references/index.md': 'See [more](../extra/more.md), and [all of it](./).\n',
    'extra/more.md': 'See [last](last.md).\n',
    'extra/last.md': '# Last\n',
  };
  const byFile = checkSkillLinks('See [the index](references/index.md).', files);
  assert.equal(byFile.code, 0, byFile.output);

  const byDirectory = checkSkillLinks('See the [references](references/) folder.', files);
  assert.equal(byDirectory.code, 0, byDirectory.output);
});

test('literal credentials are rejected, including positional ones and inside __fixtures__', () => {
  const result = runScript('check-security.mjs', fixture('invalid-security'));
  assert.equal(result.code, 1);
  assert.match(result.output, /EXAMPLE_API_KEY/);
  assert.match(result.output, /--api-key/);
  assert.match(result.output, /__fixtures__\/setup\.sh: machine-specific absolute path/);
});

test('credential shapes are recognized wherever they appear', () => {
  // Assembled at runtime so no committed file carries a token-shaped literal.
  const token = `${'s'}k-live-${'a'.repeat(20)}`;
  assert.equal(looksLikeCredential(token), true);
  assert.equal(looksLikeCredential('npx'), false);

  const problems = findSecrets({ servers: { demo: { env: { PLAIN_SETTING: token } } } });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /looks like a live credential/);

  assert.deepEqual(findSecrets({ env: { API_KEY: '${DEMO_KEY}' } }), []);
  assert.equal(findSecrets({ env: { API_KEY: 'literal' } }).length, 1);
});

test('a placeholder in an array under a secret key passes', () => {
  assert.deepEqual(checkConfig({ apiKey: ['${API_KEY}'] }).messages, []);
});

test('booleans and null under a secret key pass', () => {
  for (const config of [
    { password: true },
    { password: false },
    { password: null },
    { token_ttl: true },
    { max_tokens: null },
  ]) {
    assert.deepEqual(checkConfig(config).messages, [], JSON.stringify(config));
  }
});

test('a literal string under a secret key is reported whatever the key name, a placeholder passes', () => {
  assert.deepEqual(checkConfig({ password: 'literal' }).messages, [literalValue('"password"')]);
  assert.deepEqual(checkConfig({ max_tokens: '4096' }).messages, [literalValue('"max_tokens"')]);
  assert.deepEqual(checkConfig({ token_ttl: 'literal' }).messages, [literalValue('"token_ttl"')]);
  assert.deepEqual(checkConfig({ password: '${DB_PASSWORD}' }).messages, []);
});

test('values under keys that name no secret pass', () => {
  const config = { command: 'npx', port: 8080, args: ['literal', 8080] };
  assert.deepEqual(checkConfig(config).messages, []);
});

test('an empty array under a secret key passes', () => {
  assert.deepEqual(checkConfig({ apiKey: [] }).messages, []);
});

test('a literal nested under a secret key is reported with its path', () => {
  assert.deepEqual(checkConfig({ apiKeys: { prod: 'literal', dev: '${DEV_KEY}' } }).messages, [
    literalValue('"apiKeys".prod'),
  ]);
  assert.deepEqual(checkConfig({ password: [['x']] }).messages, [literalValue('"password"[0][0]')]);
});

test('a limit or a kind nested under a secret key passes', () => {
  assert.deepEqual(checkConfig({ token: { max: 4096, type: 'bearer' } }).messages, []);
});

test('an object in an array under a secret key is still checked key by key', () => {
  const config = { apiKey: [{ password: 'literal' }] };
  assert.deepEqual(checkConfig(config).messages, [literalValue('"password"')]);
});

test('a literal string in an array under a secret key is reported with its index', () => {
  const { messages } = checkConfig({ apiKey: ['literal'] });
  assert.deepEqual(messages, [literalValue('"apiKey"[0]')]);
});

test('placeholders in an array under a secret key pass, the literal beside them is reported', () => {
  const { messages } = checkConfig({ apiKey: ['${API_KEY}', 'literal', '', '$API_KEY'] });
  assert.deepEqual(messages, [literalValue('"apiKey"[1]')]);
});

test('every literal string in an array under a secret key is reported', () => {
  const { messages } = checkConfig({ apiKey: ['first-literal', 'second-literal'] });
  assert.deepEqual(messages, [literalValue('"apiKey"[0]'), literalValue('"apiKey"[1]')]);
});

test('a string in an array is reported unless the whole of it is a placeholder', () => {
  const { messages } = checkConfig({ apiKey: ['Bearer ${TOKEN}', '$api_key'] });
  assert.deepEqual(messages, [literalValue('"apiKey"[0]'), literalValue('"apiKey"[1]')]);
});

test('an array that names secrets or methods passes, a literal beside a name is reported', () => {
  assert.deepEqual(checkConfig({ requiredSecrets: ['API_KEY'] }).messages, []);
  const methods = { token_endpoint_auth_methods: ['client_secret_basic'] };
  assert.deepEqual(checkConfig(methods).messages, []);
  const { messages } = checkConfig({ requiredSecrets: ['API_KEY', 'literal', 'ABCD_1234'] });
  assert.deepEqual(messages, [
    literalValue('"requiredSecrets"[1]'),
    literalValue('"requiredSecrets"[2]'),
  ]);
});

test('a literal joined to a secret flag is reported without being printed', () => {
  const flagged = 'args[0] passes "--api-key" a literal value — use a ${VAR} placeholder';
  for (const args of [['--api-key=literal'], ['--api-key=literal', 'x'], ['--api-key=12345678']]) {
    const { output, messages } = checkConfig({ args });
    assert.deepEqual(messages, [flagged], JSON.stringify(args));
    assert.doesNotMatch(output, /=literal|12345678/);
  }
});

test('a placeholder, a limit or a boolean joined to a secret flag passes', () => {
  const args = ['--api-key=${API_KEY}', '--max-tokens=4096', '--use-token=true'];
  assert.deepEqual(checkConfig({ args }).messages, []);
});

test('a number after a secret flag is reported unless the flag names a limit', () => {
  assert.deepEqual(checkConfig({ args: ['--api-key', 12345678] }).messages, [
    'args[0] passes "--api-key" a literal value — use a ${VAR} placeholder',
  ]);
  assert.deepEqual(checkConfig({ args: ['--max-tokens', 4096] }).messages, []);
});

test('an element another rule names is reported by both rules', () => {
  const placeholder = 'use a ${VAR} placeholder';
  assert.deepEqual(checkConfig({ tokens: ['--api-key', 'x'] }).messages, [
    literalValue('"tokens"[0]'),
    literalValue('"tokens"[1]'),
    `tokens[0] passes "--api-key" a literal value — ${placeholder}`,
  ]);
  // Assembled at runtime so no committed file carries a token-shaped literal.
  const token = `${'s'}k-live-${'a'.repeat(20)}`;
  assert.deepEqual(checkConfig({ apiKey: [token] }).messages, [
    literalValue('"apiKey"[0]'),
    'apiKey[0] looks like a live credential',
  ]);
});

test('an unquoted number under a secret key is reported without being printed', () => {
  const { output, messages } = checkConfig({ password: 12345678 });
  assert.deepEqual(messages, [literalValue('"password"')]);
  assert.doesNotMatch(output, /12345678/);
});

test('in an array under a secret key a number is reported and booleans and null are not', () => {
  const { output, messages } = checkConfig({ apiKey: [12345678, true, null] });
  assert.deepEqual(messages, [literalValue('"apiKey"[0]')]);
  assert.doesNotMatch(output, /12345678/);
});

test('a number under admin_token is reported: admin is not the word min', () => {
  const { output, messages } = checkConfig({ admin_token: 12345678 });
  assert.deepEqual(messages, [literalValue('"admin_token"')]);
  assert.doesNotMatch(output, /12345678/);
});

test('zero, a negative and a fractional number under a secret key are reported', () => {
  for (const password of [0, -1, 1.5]) {
    const { messages } = checkConfig({ password });
    assert.deepEqual(messages, [literalValue('"password"')], `password: ${password}`);
  }
});

test('a number under maxtokens is reported: a name with no word boundary is not a limit', () => {
  const { messages } = checkConfig({ maxtokens: 4096 });
  assert.deepEqual(messages, [literalValue('"maxtokens"')]);
});

test('a number under a secret key that names a limit or a lifetime passes', () => {
  for (const config of [{ max_tokens: 4096 }, { tokenLimit: 1000 }, { token_ttl: 3600 }]) {
    assert.deepEqual(checkConfig(config).messages, [], JSON.stringify(config));
  }
});

test('in an array under a limits key numbers pass and a literal string is still reported', () => {
  assert.deepEqual(checkConfig({ token_limits: [1000, 4096] }).messages, []);
  const { messages } = checkConfig({ token_limits: ['literal'] });
  assert.deepEqual(messages, [literalValue('"token_limits"[0]')]);
});

test('a number passes under a name that holds any word for a limit, a count or a lifetime', () => {
  const names = [
    'token_max',
    'token_min',
    'token_limit',
    'token_limits',
    'token_count',
    'token_counts',
    'token_num',
    'token_length',
    'token_ttl',
    'token_timeout',
    'token_expiry',
    'token_expires',
    'token_expiration',
    'token_lifetime',
    'tokens',
    'tokenBudget',
    'tokensPerMinute',
    'tokenSize',
    'token_window',
    'token_expire',
    'tokenRefreshInterval',
    'tokenRetries',
    'token_seconds',
    'token_version',
    'token_port',
    'secret_per_minute',
  ];
  const { messages } = checkConfig(Object.fromEntries(names.map((name) => [name, 1])));
  assert.deepEqual(messages, []);
});

test('words of a key name are split on hyphens, dots and spaces as on underscores', () => {
  const config = { 'token-max': 1, 'token.max': 1, 'token max': 1 };
  assert.deepEqual(checkConfig(config).messages, []);
});

test('words of a key name are split at case boundaries, after acronyms and digits too', () => {
  const config = { tokenLimit: 1, APITokenTTL: 1, MAXTokens: 1, token2Max: 1 };
  assert.deepEqual(checkConfig(config).messages, []);
});

test('literal values under secret keys of a committed config are rejected and not printed', () => {
  const { code, output } = runScript('check-security.mjs', fixture('invalid-security'));
  assert.equal(code, 1);
  assert.match(output, /check-security: 5 problem\(s\)/);
  const report = (name) => `plugins/leaky-plugin/.mcp.json: ${literalValue(name)}`;
  assert.ok(output.includes(report('"password"')), output);
  assert.ok(output.includes(report('"apiKey"[0]')), output);
  assert.doesNotMatch(output, /12345678|synthetic-array-literal/);
});

test('an ignored file with a config name that no plugin declares is not reported', () => {
  const { problems } = checkTree(
    {
      '.gitignore': 'plugins/demo/.mcp.json\n',
      'plugins/demo/.mcp.json': serverConfig(LITERAL),
    },
    { git: true },
  );
  assert.deepEqual(problems, []);
});

test('a literal in a config declared as mcpServers under its own name is reported', () => {
  const { problems } = checkTree({
    'plugins/demo/plugin.meta.json': declaring({ mcpServers: './config/server.json' }),
    'plugins/demo/config/server.json': serverConfig(LITERAL),
  });
  assert.deepEqual(problems, [literalIn('plugins/demo/config/server.json')]);
});

test('a literal in a config declared as hooks under its own name is reported', () => {
  const { problems } = checkTree({
    'plugins/demo/plugin.meta.json': declaring({ hooks: './config/on-start.json' }),
    'plugins/demo/config/on-start.json': serverConfig(LITERAL),
  });
  assert.deepEqual(problems, [literalIn('plugins/demo/config/on-start.json')]);
});

test('a declared config that holds only placeholders passes', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: './config/server.json' }),
      'plugins/demo/config/server.json': serverConfig('${API_KEY}'),
    });
    assert.deepEqual(problems, [], key);
  }
});

test('a file that is neither declared nor named like a config is not searched for secrets', () => {
  const { problems } = checkTree({
    'plugins/demo/plugin.meta.json': declaring({ mcpServers: './config/server.json' }),
    'plugins/demo/config/server.json': serverConfig('${API_KEY}'),
    'plugins/demo/config/other.json': serverConfig(LITERAL),
  });
  assert.deepEqual(problems, []);
});

test('hooks.json, .mcp.json and mcp.json are searched whether or not anything declares them', () => {
  const entries = { 'plugins/demo/plugin.meta.json': declaring({}) };
  const expected = [];
  for (const plugin of ['bare', 'demo']) {
    for (const name of ['.mcp.json', 'hooks.json', 'mcp.json']) {
      entries[`plugins/${plugin}/${name}`] = serverConfig(LITERAL);
      expected.push(literalIn(`plugins/${plugin}/${name}`));
    }
  }
  assert.deepEqual(checkTree(entries).problems.toSorted(), expected.toSorted());
});

test('a declared path written without ./ is checked like any other', () => {
  const { problems } = checkTree({
    'plugins/demo/plugin.meta.json': declaring({ hooks: 'config/server.json' }),
    'plugins/demo/config/server.json': serverConfig(LITERAL),
  });
  assert.deepEqual(problems, [literalIn('plugins/demo/config/server.json')]);
});

test('each plugin declares paths from its own directory', () => {
  const entries = {};
  for (const plugin of ['demo', 'other']) {
    const meta = declaring({ mcpServers: './config/server.json' });
    entries[`plugins/${plugin}/plugin.meta.json`] = meta;
    entries[`plugins/${plugin}/config/server.json`] = serverConfig(LITERAL);
  }
  assert.deepEqual(checkTree(entries).problems, [
    literalIn('plugins/demo/config/server.json'),
    literalIn('plugins/other/config/server.json'),
  ]);
});

test('the committed declared-config fixture is rejected without printing the value', () => {
  const { code, output } = runScript('check-security.mjs', fixture('declared-config'));
  assert.equal(code, 1, output);
  assert.match(output, /check-security: 1 problem\(s\)/);
  const report = literalIn('plugins/leaky-plugin/config/server.json');
  assert.ok(output.includes(`  ${report}\n`), output);
  assert.ok(!output.includes(LITERAL), output);
});

test('a declared config is searched whatever its extension', () => {
  const refusedType =
    'plugins/demo/config/server: file "server" is not allowed inside plugins/ — ' +
    'ship source, not binaries';
  for (const key of COMPONENT_KEYS) {
    for (const [name, earlier] of [
      ['server.yaml', []],
      ['server.svg', []],
      ['server', [refusedType]],
    ]) {
      const { problems } = checkTree({
        'plugins/demo/plugin.meta.json': declaring({ [key]: `./config/${name}` }),
        [`plugins/demo/config/${name}`]: serverConfig(LITERAL),
      });
      const expected = [...earlier, literalIn(`plugins/demo/config/${name}`)];
      assert.deepEqual(problems, expected, `${key} ${name}`);
    }
  }
});

/** The report of the `.mcp.json` of a plugin that holds `text`, without the name of the file. */
function mcpProblems(text) {
  const file = 'plugins/demo/.mcp.json';
  const { problems, output } = checkTree({ [file]: text });
  for (const problem of problems) assert.ok(problem.startsWith(`${file}: `), output);
  return problems.map((problem) => problem.slice(file.length + 2));
}
const argsProblems = (...args) => mcpProblems(JSON.stringify({ args }));

test('a flag and a literal in one string are reported anywhere in args, by the name of the flag', () => {
  for (const item of [
    `--api-key ${LITERAL}`,
    `--api-key\t${LITERAL}`,
    `--api-key  ${LITERAL} --port 1`,
    `--api-key "${LITERAL}"`,
    `--api-key=${LITERAL} --port 1`,
    `--api-key = ${LITERAL}`,
    `--api-key:${LITERAL}`,
    `--api-key: ${LITERAL}`,
    `--api-key \${API_KEY}${LITERAL}`,
    `--api-key=\${API_KEY} ${LITERAL}`,
    '--api-key 12345678',
  ]) {
    const flagged = (i) => `args[${i}] passes "--api-key" a literal value — use a \${VAR} placeholder`;
    assert.deepEqual(argsProblems(item), [flagged(0)], item);
    assert.deepEqual(argsProblems(item, 'next'), [flagged(0)], item);
    assert.deepEqual(argsProblems('first', item, 'next'), [flagged(1)], item);
  }
});

test('a flag and a placeholder in one string pass, whatever follows them', () => {
  for (const item of [
    '--api-key ${API_KEY}',
    '--api-key $API_KEY',
    '--api-key "${API_KEY}"',
    '--api-key ${input:my key}',
    '--api-key ${API_KEY} --port 1',
    '--api-key ${API_KEY} serve',
    '--api-key=${API_KEY} --port 1',
    '--api-key = ${API_KEY}',
    '--api-key: ${API_KEY}',
    '--use-token --port 1',
    '--use-token -p 1',
  ]) {
    assert.deepEqual(argsProblems(item), [], item);
    assert.deepEqual(argsProblems(item, 'next'), [], item);
  }
});

test('a flag that ends in a space takes the next argument as its value', () => {
  assert.equal(argsProblems('--api-key ', LITERAL).length, 1);
  assert.deepEqual(argsProblems('--api-key ', '${API_KEY}'), []);
});

test('every flag of a string that starts with one is judged by its own value', () => {
  const passes = (flag, i = 0) => `args[${i}] passes "${flag}" a literal value — use a \${VAR} placeholder`;
  for (const [args, problems] of [
    [[`--token=\${T} --password ${LITERAL}`], [passes('--password')]],
    [[`--token \${T} --password ${LITERAL}`, 'next'], [passes('--password')]],
    [[`--use-token --password=${LITERAL}`], [passes('--password')]],
    [[`--max-tokens=4096 -api-key ${LITERAL}`], [passes('-api-key')]],
    [[`--port 1 --api-key ${LITERAL}`], [passes('--api-key')]],
    [[`--token ${LITERAL} --password ${LITERAL}`], [passes('--token'), passes('--password')]],
    [['--token=${T} --password', LITERAL], [passes('--password')]],
    [['--token=${T} --password ${P} -p 1'], []],
    [['--token: ${T} -password ${P}'], []],
    [['--password --port 1', 'next'], []],
    [['--prompt "send --token abc"'], []],
  ]) {
    assert.deepEqual(argsProblems(...args), problems, JSON.stringify(args));
  }
});

test('text joined to a placeholder is a literal unless it has the form of a flag', () => {
  for (const text of [`-9${LITERAL}`, `-${LITERAL}`, `-secret-${LITERAL}`, LITERAL]) {
    assert.equal(argsProblems(`--password=\${PREFIX} ${text}`).length, 1, text);
  }
  for (const flag of ['-p 1', '--port 1', '-v']) {
    assert.deepEqual(argsProblems(`--password=\${PASSWORD} ${flag}`), [], flag);
  }
});

test('a flag that ends in a colon takes the next argument as its value', () => {
  for (const flag of ['--api-key:', '--api-key: ']) {
    assert.deepEqual(argsProblems(flag, LITERAL), [
      'args[0] passes "--api-key" a literal value — use a ${VAR} placeholder',
    ]);
    assert.deepEqual(argsProblems(flag, '${API_KEY}'), []);
  }
});

test('a limit or a setting passes in one string and in two', () => {
  for (const [flag, value] of [
    ['--max-tokens', '4096'],
    ['--use-token', 'true'],
  ]) {
    assert.deepEqual(argsProblems(`${flag} ${value}`, 'next'), []);
    assert.deepEqual(argsProblems(flag, value, 'next'), []);
  }
});

test('a repeated key is reported at any depth, by its place and without its values', () => {
  const repeated = (place) => `"${place}" is repeated in one object, so a value of it is not checked — keep one`;
  for (const [text, places] of [
    [`{"env": {"API_KEY": "${LITERAL}", "API_KEY": "\${API_KEY}"}}`, ['env.API_KEY']],
    [`{"env": {"API_KEY": "${LITERAL}", "API\\u005fKEY": "\${API_KEY}"}}`, ['env.API_KEY']],
    [`{"env": {"API_KEY": "${LITERAL}"}, "env": {}}`, ['env']],
    [`{"a": [{}, {"b": {"k": "${LITERAL}", "k" : 1, "k": 2}}]}`, ['a[1].b.k']],
    ['{"a": 1, "b": {"c": 1, "c": 2}, "a": 2}', ['b.c', 'a']],
    ['{"__proto__": 1, "__proto__": 2}', ['__proto__']],
  ]) {
    assert.deepEqual(mcpProblems(text), places.map(repeated), text);
  }
});

test('the same key in different objects, and text that looks like a key, are not repeated keys', () => {
  for (const text of [
    '{"a": {"k": 1}, "b": {"k": 1}, "k": [{"k": 1}, {"k": 1}]}',
    '{"a": "\\"a\\": 1, {", "b": ["a", "a"], "c": "}", "d": "\\\\", "e": ":"}',
    '[]',
    '"text"',
  ]) {
    assert.deepEqual(mcpProblems(text), [], text);
  }
});

test('no check quotes a file that is not valid JSON', () => {
  const broken = `{"API_KEY": ${LITERAL}}`;
  for (const [file, scripts] of [
    ['.mcp.json', ['check-security.mjs']],
    ['plugin.meta.json', ['check-security.mjs', 'check-portability.mjs', 'sync-manifests.mjs']],
    ['.claude-plugin/plugin.json', ['check-links.mjs']],
  ]) {
    const root = copyFixture('valid');
    writeFileSync(path.join(root, 'plugins', 'demo-plugin', file), broken);
    for (const script of scripts) {
      const { code, output } = runScript(script, root);
      assert.equal(code, 1, output);
      assert.ok(output.includes(`plugins/demo-plugin/${file}: not valid JSON — rewrite it as plain JSON`), output);
      assert.doesNotMatch(output, /synth|API_KEY/, script);
    }
  }
});

test('a declared config that is not plain JSON is reported as not valid JSON', () => {
  for (const key of COMPONENT_KEYS) {
    const { output, problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: './config/server.jsonc' }),
      'plugins/demo/config/server.jsonc': NOT_JSON,
    });
    assert.equal(problems.length, 1, `${key}: ${output}`);
    assert.ok(problems[0].startsWith('plugins/demo/config/server.jsonc: not valid JSON — rewrite it as plain JSON'), output);
  }
});

test('a declared directory is reported, it must point at a file', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: './hooks/' }),
      'plugins/demo/hooks/on-start.json': serverConfig(LITERAL),
    });
    assert.deepEqual(problems, [directory(key, './hooks/')]);
  }
});

test('a declared file in node_modules is reported as not checked', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: './node_modules/s.json' }),
      'plugins/demo/node_modules/s.json': serverConfig(LITERAL),
    });
    assert.deepEqual(problems, [notChecked(key, './node_modules/s.json')]);
  }
});

test('a declared file that git ignores is reported as not checked', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree(
      {
        '.gitignore': '*.local.json\n',
        'plugins/demo/plugin.meta.json': declaring({ [key]: './config/server.local.json' }),
        'plugins/demo/config/server.local.json': serverConfig(LITERAL),
      },
      { git: true },
    );
    assert.deepEqual(problems, [notChecked(key, './config/server.local.json')]);
  }
});

test('an ignored declared file with a non-ASCII name is reported as not checked', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree(
      {
        '.gitignore': '*.local.json\n',
        'plugins/demo/plugin.meta.json': declaring({ [key]: './config/é.local.json' }),
        'plugins/demo/config/é.local.json': serverConfig(LITERAL),
      },
      { git: true },
    );
    assert.deepEqual(problems, [notChecked(key, './config/é.local.json')]);
  }
});

test('a declared file that git tracks is searched even when a pattern ignores its name', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree(
      {
        '.gitignore': '*.local.json\n',
        'plugins/demo/plugin.meta.json': declaring({ [key]: './config/server.local.json' }),
        'plugins/demo/config/server.local.json': serverConfig(LITERAL),
      },
      { git: true, tracked: ['plugins/demo/config/server.local.json'] },
    );
    assert.deepEqual(problems, [literalIn('plugins/demo/config/server.local.json')]);
  }
});

test('a declared link to a file the checks do not see is reported as not checked', () => {
  /** Each `target` is written relative to the link, which sits in `plugins/demo/config/`. */
  const targets = [
    { target: '../node_modules/s.json', file: 'plugins/demo/node_modules/s.json' },
    { target: 'server.local.json', file: 'plugins/demo/config/server.local.json', git: true },
    { target: '../../other/config/server.json', file: 'plugins/other/config/server.json' },
    {
      target: '../../demo-extra/config/server.json',
      file: 'plugins/demo-extra/config/server.json',
    },
    { target: '../../../shared/server.json', file: 'shared/server.json' },
  ];
  for (const key of COMPONENT_KEYS) {
    for (const { target, file, git } of targets) {
      const { problems } = checkTree(
        {
          '.gitignore': '*.local.json\n',
          'plugins/demo/plugin.meta.json': declaring({ [key]: './config/link.json' }),
          'plugins/demo/config/link.json': { link: target },
          [file]: serverConfig(LITERAL),
        },
        { git },
      );
      assert.deepEqual(problems, [notChecked(key, './config/link.json')], `${key} ${target}`);
    }
  }
});

test('a declared link to a file of the plugin is searched and named by the declared path', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: './config/link.json' }),
      'plugins/demo/config/link.json': { link: 'real.json' },
      'plugins/demo/config/real.json': serverConfig(LITERAL),
    });
    assert.deepEqual(problems, [literalIn('plugins/demo/config/link.json')]);
  }
});

test('a declared path where nothing exists is reported as missing', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: './config/absent.json' }),
    });
    assert.deepEqual(problems, [missing(key, './config/absent.json')]);
  }
});

test('a declared path outside the plugin is reported and the file is not read', () => {
  for (const key of COMPONENT_KEYS) {
    for (const outside of [{ 'outside.json': serverConfig(LITERAL) }, {}]) {
      const { problems } = checkTree({
        'plugins/demo/plugin.meta.json': declaring({ [key]: './../../outside.json' }),
        ...outside,
      });
      assert.deepEqual(problems, [escapes(key, './../../outside.json')]);
    }
  }
});

test('a neighbor plugin whose name starts with this one is outside the plugin', () => {
  for (const key of COMPONENT_KEYS) {
    const value = './../demo-extra/config/server.json';
    const { problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: value }),
      'plugins/demo-extra/config/server.json': serverConfig(LITERAL),
    });
    assert.deepEqual(problems, [escapes(key, value)]);
  }
});

test('a declared file under .git is reported as not checked', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: './.git/s.json' }),
      'plugins/demo/.git/s.json': serverConfig(LITERAL),
    });
    assert.deepEqual(problems, [notChecked(key, './.git/s.json')]);
  }
});

test('a bad path declared under both keys is reported once for each key', () => {
  const { problems } = checkTree({
    'plugins/demo/plugin.meta.json': declaring({
      mcpServers: './config/absent.json',
      hooks: './config/absent.json',
    }),
  });
  assert.deepEqual(problems, [
    missing('hooks', './config/absent.json'),
    missing('mcpServers', './config/absent.json'),
  ]);
});

test('a declared directory is reported and a file named like a config inside it is searched', () => {
  for (const key of COMPONENT_KEYS) {
    const { problems } = checkTree({
      'plugins/demo/plugin.meta.json': declaring({ [key]: './hooks/' }),
      'plugins/demo/hooks/hooks.json': serverConfig(LITERAL),
    });
    assert.deepEqual(problems, [
      literalIn('plugins/demo/hooks/hooks.json'),
      directory(key, './hooks/'),
    ]);
  }
});

/**
 * Asserts that the tree of `entries` plus `file` names the literal in `file` once and, when the
 * file does not parse, the parse error once.
 */
function assertEachProblemOnce(entries, file, label) {
  const literal = checkTree({ ...entries, [file]: serverConfig(LITERAL) });
  assert.deepEqual(literal.problems, [literalIn(file)], label);

  const { output, problems } = checkTree({ ...entries, [file]: NOT_JSON });
  assert.equal(problems.length, 1, `${label}: ${output}`);
  assert.ok(problems[0].startsWith(`${file}: not valid JSON — rewrite it as plain JSON`), output);
}

test('a declared file named like a config reports each problem once', () => {
  for (const [key, name] of [
    ['mcpServers', '.mcp.json'],
    ['hooks', 'hooks/hooks.json'],
  ]) {
    const meta = declaring({ [key]: `./${name}` });
    const entries = { 'plugins/demo/plugin.meta.json': meta };
    assertEachProblemOnce(entries, `plugins/demo/${name}`, key);
  }
});

test('a config declared by another spelling or through a link reports each problem once', () => {
  for (const key of COMPONENT_KEYS) {
    for (const [value, link] of [
      ['./config/../.mcp.json', {}],
      ['./config/link.json', { 'plugins/demo/config/link.json': { link: '../.mcp.json' } }],
    ]) {
      const entries = { 'plugins/demo/plugin.meta.json': declaring({ [key]: value }), ...link };
      assertEachProblemOnce(entries, 'plugins/demo/.mcp.json', `${key} ${value}`);
    }
  }
});

test('one file declared under both keys reports each problem once', () => {
  for (const hooks of ['./config/server.json', './config/../config/server.json']) {
    const meta = declaring({ mcpServers: './config/server.json', hooks });
    const entries = { 'plugins/demo/plugin.meta.json': meta };
    assertEachProblemOnce(entries, 'plugins/demo/config/server.json', hooks);
  }
});

test('a tree reached through a symbolic link is checked like any other', () => {
  const { problems } = checkTree(
    {
      'plugins/demo/plugin.meta.json': declaring({
        hooks: './config/server.json',
        mcpServers: './.mcp.json',
      }),
      'plugins/demo/config/server.json': serverConfig(LITERAL),
      'plugins/demo/.mcp.json': serverConfig(LITERAL),
    },
    { viaLink: true },
  );
  assert.deepEqual(problems, [
    literalIn('plugins/demo/.mcp.json'),
    literalIn('plugins/demo/config/server.json'),
  ]);
});

/** A plugin sorting after `broken`, whose declared config holds a literal. */
const LEAKY_NEIGHBOR = {
  'plugins/demo/plugin.meta.json': declaring({ mcpServers: './config/server.json' }),
  'plugins/demo/config/server.json': serverConfig(LITERAL),
};
/** The report line about `plugins/broken/plugin.meta.json`. */
const aboutBroken = (problem) => `plugins/broken/plugin.meta.json: ${problem}`;
const UNPARSEABLE =
  'not valid JSON — rewrite it as plain JSON; the configs it declares are not checked';
const MISSHAPEN =
  'must be an object whose "components" is an object or null — ' +
  'rewrite it in that shape; the configs it declares are not checked';
const notAPath = (key) => `components.${key} must be a path string or null`;

/** What check-security reports for `meta` in `plugins/broken`, next to the leaky plugin. */
const checkBroken = (meta) =>
  checkTree({ 'plugins/broken/plugin.meta.json': meta, ...LEAKY_NEIGHBOR });

test('a declaration that cannot be read is reported and the other plugins are checked', () => {
  const cases = [[`{"env": ${LITERAL}}`, UNPARSEABLE]];
  for (const key of COMPONENT_KEYS) {
    for (const value of [{ env: { API_KEY: LITERAL } }, 1, 0, false, ['./config/server.json']]) {
      cases.push([declaring({ [key]: value }), notAPath(key)]);
    }
  }
  for (const [meta, problem] of cases) {
    assert.deepEqual(
      checkBroken(meta).problems,
      [aboutBroken(problem), literalIn('plugins/demo/config/server.json')],
      meta,
    );
  }
});

test('a plugin.meta.json of the wrong shape is reported once', () => {
  for (const meta of [
    'null',
    '[]',
    declaring('./config/server.json'),
    declaring([]),
    declaring(''),
    declaring(false),
    declaring(0),
  ]) {
    assert.deepEqual(
      checkBroken(meta).problems,
      [aboutBroken(MISSHAPEN), literalIn('plugins/demo/config/server.json')],
      meta,
    );
  }
});

test('a report about plugin.meta.json quotes neither its text nor a value of the wrong type', () => {
  for (const [meta, problem] of [
    [`{"env": ${LITERAL}}`, UNPARSEABLE],
    [declaring({ mcpServers: { env: { API_KEY: LITERAL } } }), notAPath('mcpServers')],
  ]) {
    const { output, problems } = checkTree({ 'plugins/broken/plugin.meta.json': meta });
    assert.deepEqual(problems, [aboutBroken(problem)], meta);
    assert.doesNotMatch(output, /synthetic/, meta);
  }
});

test('a value of the wrong type under one key leaves the other key checked', () => {
  const { problems } = checkTree({
    'plugins/demo/plugin.meta.json': declaring({ hooks: 1, mcpServers: './config/server.json' }),
    'plugins/demo/config/server.json': serverConfig(LITERAL),
  });
  assert.deepEqual(problems, [
    `plugins/demo/plugin.meta.json: ${notAPath('hooks')}`,
    literalIn('plugins/demo/config/server.json'),
  ]);
});

test('a plugin that declares no config passes', () => {
  for (const meta of [
    declaring({ mcpServers: null, hooks: null }),
    declaring({ mcpServers: '', hooks: '' }),
    declaring({}),
    declaring(null),
    JSON.stringify({}),
  ]) {
    const { problems } = checkTree({ 'plugins/demo/plugin.meta.json': meta });
    assert.deepEqual(problems, [], meta);
  }
});

test('a declared value no file can have is reported as missing and the other plugins are checked', () => {
  for (const key of COMPONENT_KEYS) {
    for (const value of [`./${'a'.repeat(300)}.json`, './config/\u0000.json']) {
      const problem = `points at missing file — create it or set components.${key} to null`;
      assert.deepEqual(
        checkBroken(declaring({ [key]: value })).problems,
        [
          aboutBroken(`components.${key} "${value}" ${problem}`),
          literalIn('plugins/demo/config/server.json'),
        ],
        key,
      );
    }
  }
});

test('markdown scanning ignores fences, code spans and HTML comments', () => {
  const stripped = stripNonProse(
    ['before', '```markdown', '[x](./nope.md)', '```', '`[y](./nope.md)`', '<!-- [z](./nope.md) -->', 'after'].join(
      '\n',
    ),
  );
  assert.doesNotMatch(stripped, /nope\.md/);
  assert.match(stripped, /before/);
  assert.match(stripped, /after/);
  assert.equal(stripped.split('\n').length, 7, 'line numbers must survive stripping');
});

test('the link grammar sees every destination a reachable file can be named by', () => {
  // A miss here is not a skipped check: reachability reads the same grammar and
  // reports anything it cannot see as an orphan, so each of these would fail CI
  // on a file that is correctly linked.
  assert.deepEqual(
    linkTargets('[![thumb](assets/thumb.png)](references/linked.md)'),
    ['assets/thumb.png', 'references/linked.md'],
    'a nested destination must not be swallowed by the outer link',
  );
  assert.deepEqual(
    linkTargets('<img src="assets/logo.png"> and <a href="references/x.md">x</a>'),
    ['assets/logo.png', 'references/x.md'],
    'HTML is valid Markdown and carries real paths',
  );
  assert.deepEqual(linkTargets('[a](<references/with space.md>)'), ['references/with space.md']);
  assert.deepEqual(linkTargets('[a](https://example.org) [b](#anchor)'), [], 'external and anchor');
});

test('the link grammar skips any RFC 3986 scheme, protocol-relative URL, or anchor while keeping absolute paths', () => {
  assert.deepEqual(
    linkTargets(
      [
        '[a](ftp://h/f)',
        '[b](//cdn.example.com/a.png)',
        '[c](HTTPS://example.org/x)',
        '[d](custom+v1.0-scheme:opaque)',
        '[e](mailto:a@example.org)',
        '[f](#section)',
        '[g](/abs/path.md)',
        '[h](references/guide.md#section)',
      ].join(' '),
    ),
    ['/abs/path.md', 'references/guide.md#section'],
  );
  assert.deepEqual(linkTargets('<img src="//cdn.example.com/a.png"><a href="ftp://h/f">f</a>'), []);
});

test('the link grammar parses balanced parentheses, titles, nested images, and bracketed destinations', () => {
  assert.deepEqual(linkTargets('[a](notes(1).md)'), ['notes(1).md']);
  assert.deepEqual(linkTargets('[a](foo(a)(b).md)'), ['foo(a)(b).md']);
  assert.deepEqual(linkTargets('[a](foo(a(b)).md)'), ['foo(a(b)).md']);
  assert.deepEqual(linkTargets('[a](notes(1).md "Double")'), ['notes(1).md']);
  assert.deepEqual(linkTargets("[a](notes(1).md 'Single')"), ['notes(1).md']);
  assert.deepEqual(linkTargets('[a](notes(1).md (Paren title))'), ['notes(1).md']);
  assert.deepEqual(linkTargets('[a](<references/with space(1).md> "Title")'), [
    'references/with space(1).md',
  ]);
  assert.deepEqual(linkTargets('[![thumb](assets/thumb(1).png)](references/linked(2).md)'), [
    'assets/thumb(1).png',
    'references/linked(2).md',
  ]);
  assert.deepEqual(linkTargets('(see [a](notes(1).md))'), ['notes(1).md']);
});

test('the link grammar handles unbalanced parentheses safely without swallowing following links', () => {
  assert.deepEqual(linkTargets('[bad](unclosed(foo'), []);
  assert.deepEqual(linkTargets('[bad](unclosed(foo) [good](ok.md)'), ['ok.md']);
  assert.deepEqual(linkTargets('[bad](unclosed(foo [good](ok.md)'), ['ok.md']);
  assert.deepEqual(linkTargets('[bad](foo(bar) extra) [good](ok.md)'), ['ok.md']);
  assert.deepEqual(linkTargets('[bad](foo(bar)) [good](ok.md)'), ['foo(bar)', 'ok.md']);
  assert.deepEqual(linkTargets(`[deep](a${'('.repeat(33)}b${')'.repeat(33)}.md) [good](ok.md)`), [
    'ok.md',
  ]);
});

test('the link grammar rejects bracketed destinations containing a newline', () => {
  assert.deepEqual(linkTargets('[a](<references/one\ntwo.md>) [b](<ok.md>)'), ['ok.md']);
  assert.deepEqual(linkTargets('[a](<references/one\r\ntwo.md>) [b](<ok.md>)'), ['ok.md']);
});

test('the link grammar scans adversarial repeated link openers in linear time', () => {
  for (const [input, expected] of [
    [']('.repeat(40000), []],
    ['](('.repeat(40000), []],
    ['](<'.repeat(40000), []],
    ['](('.repeat(40000) + ')', []],
    ['](a'.repeat(40000) + ' x)', []],
    ['](x ('.repeat(40000) + ')', []],
    ['](<a'.repeat(40000) + '>)', ['a']],
  ]) {
    const start = performance.now();
    assert.deepEqual(linkTargets(input), expected);
    assert.ok(performance.now() - start < 250, `took too long on input length ${input.length}`);
  }
});

test('check-links accepts ftp, protocol-relative, and balanced-parenthesis local links without false errors', () => {
  const result = checkSkillLinks(
    [
      'See [ftp](ftp://h/f), ![cdn](//cdn.example.com/a.png), [notes](references/notes(1).md),',
      '[nested](references/foo(a(b)).md), and [![thumb](assets/thumb(1).png)](references/linked(2).md "Title").',
      'Also [anchor](#top).',
    ].join('\n'),
    {
      'references/notes(1).md': '# Notes\n',
      'references/foo(a(b)).md': '# Nested\n',
      'references/linked(2).md': '# Linked\n',
      'assets/thumb(1).png': 'png',
    },
  );
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(result.unreachable, []);

  const absolute = checkSkillLinks('[abs](/abs/path.md)', {});
  assert.equal(absolute.code, 1, absolute.output);
  assert.match(absolute.output, /absolute link "\/abs\/path\.md"/);

  const missing = checkSkillLinks('[miss](references/missing(1).md)', {});
  assert.equal(missing.code, 1, missing.output);
  assert.match(missing.output, /broken link: references\/missing\(1\)\.md/);
});

test('a percent-encoded destination resolves to the file it names', () => {
  assert.deepEqual(linkPathVariants('references/my%20file.md#frag'), [
    'references/my%20file.md',
    'references/my file.md',
  ]);
  assert.deepEqual(linkPathVariants('references/plain.md'), ['references/plain.md']);
  assert.deepEqual(
    linkPathVariants('references/100%.md'),
    ['references/100%.md'],
    'a malformed escape is a literal name, not an encoding',
  );
});

test('frontmatter parser reports list and nested values as unsupported', () => {
  const parsed = parseFrontmatter(['---', 'name: x', 'tools:', '  - Read', '---', 'body'].join('\n'));
  assert.equal(parsed.fields.name, 'x');
  assert.equal(parsed.unsupported.length, 2);
});

test('frontmatter parser strips quotes and ignores comments', () => {
  const parsed = parseFrontmatter(['---', '# note', 'name: "quoted"', '---', ''].join('\n'));
  assert.equal(parsed.fields.name, 'quoted');
  assert.equal(parsed.unsupported.length, 0);
});

test('frontmatter parser flags every block scalar indicator', () => {
  for (const indicator of ['>', '|', '>-', '|-', '>+', '|2-']) {
    const parsed = parseFrontmatter(['---', `description: ${indicator}`, '  text', '---'].join('\n'));
    assert.equal(parsed.fields.description, undefined, `${indicator} was parsed as a value`);
    assert.equal(parsed.unsupported[0].reason, 'block or empty value');
  }
});

/**
 * Values a parser reads as something other than the text on the line, and
 * values it reads verbatim. REJECTED and ACCEPTED are the corpus the
 * differential test below replays against real parsers; the assertions here
 * pin the wording, which runs with no node_modules at all.
 */
const REJECTED = [
  ['Use when scaffolding on Maven: pom.xml layout', /cannot contain ": "/],
  ['Use when the build fails:', /cannot contain ": "/], // trailing ":" opens a nested map
  ['Use when fixing issue #27 today', /opens a comment/],
  ["'Don't scaffold: it breaks'", /text follows the closing '/], // quoting, gone wrong
  ["'Use when the quote never closes", /never closed/],
  ['"Use when it closes" and then keeps going', /text follows the closing "/],
  ['"Use when the report is at C:\\Users\\me"', /does not open a YAML escape/],
  ['"Use when matching \\d+ in the log"', /does not open a YAML escape/],
  ['@Use when the at sign opens the value', /cannot start with "@"/],
  ['* Use when a star opens the value', /cannot start with "\*"/],
  ['% Use when a percent opens the value', /cannot start with "%"/],
  ['`Use when a backtick opens the value', /cannot start with "`"/],
  ['- Use when a dash and a space open it', /cannot start with "-"/],
  ['? Use when a question mark opens it', /cannot start with "\?"/],
  ['|Use when a pipe opens the value', /cannot start with "\|"/],
  ['>Use when a chevron opens the value', /cannot start with ">"/],
  ['[Read, Grep]', /reads as a list/], // legal YAML, but not a string
  ['[Read, Grep', /reads as a list/],
  ['{tier: pro}', /reads as a map/],
  ['#1 choice for load tests', /reads as a comment/],
  ['&anchor Use when an anchor opens it', /reads as an anchor/],
  ['!tag Use when a tag opens the value', /reads as a tag/],
  [', Use when a comma opens the value', /depends on the agent/],
  ['true', /reads as a boolean/],
  ['True', /reads as a boolean/],
  ['TRUE', /reads as a boolean/],
  ['false', /reads as a boolean/],
  ['False', /reads as a boolean/],
  ['FALSE', /reads as a boolean/],
  ['yes', /reads as a boolean/],
  ['Yes', /reads as a boolean/],
  ['YES', /reads as a boolean/],
  ['no', /reads as a boolean/],
  ['No', /reads as a boolean/],
  ['NO', /reads as a boolean/],
  ['y', /reads as a boolean/],
  ['Y', /reads as a boolean/],
  ['n', /reads as a boolean/],
  ['N', /reads as a boolean/],
  ['on', /reads as a boolean/],
  ['On', /reads as a boolean/],
  ['ON', /reads as a boolean/],
  ['off', /reads as a boolean/],
  ['Off', /reads as a boolean/],
  ['OFF', /reads as a boolean/],
  ['null', /reads as null/],
  ['Null', /reads as null/],
  ['NULL', /reads as null/],
  ['~', /reads as null/],
  ['0', /reads as a number/],
  ['123', /reads as a number/],
  ['-42', /reads as a number/],
  ['+42', /reads as a number/],
  ['0x1a', /reads as a number/],
  ['-0x1a', /reads as a number/],
  ['+0x1a', /reads as a number/],
  ['0o17', /reads as a number/],
  ['017', /reads as a number/],
  ['0b101', /reads as a number/],
  ['1_000', /reads as a number/],
  ['3:15', /reads as a number/],
  ['12:30:45', /reads as a number/],
  ['1.5', /reads as a number/],
  ['-1.5', /reads as a number/],
  ['.5', /reads as a number/],
  ['1.', /reads as a number/],
  ['1_000.5', /reads as a number/],
  ['1e5', /reads as a number/],
  ['1.5e-5', /reads as a number/],
  ['.inf', /reads as a number/],
  ['-.inf', /reads as a number/],
  ['+.Inf', /reads as a number/],
  ['.INF', /reads as a number/],
  ['.nan', /reads as a number/],
  ['.NaN', /reads as a number/],
  ['.NAN', /reads as a number/],
  ['2024-01-01', /reads as a date/],
  ['2024-1-1', /reads as a date/],
  ['2024-01-01T00:00:00Z', /reads as a date/],
  ['2024-01-01 00:00:00', /reads as a date/],
  ['2024-01-01T00:00:00+02:00', /reads as a date/],
  ['2024-01-01T00:00:00.123Z', /reads as a date/],
];

const IMPLICIT_BY_KEY = [
  ['name', 'true'],
  ['description', 'Yes'],
  ['name', '123'],
  ['description', '2024-01-01'],
  ['name', 'null'],
  ['name', '~'],
  ['name', '3.14'],
  ['name', '0x1a'],
  ['description', '1_000'],
  ['description', '.inf'],
  ['description', '2024-01-01T00:00:00Z'],
];

const ACCEPTED = [
  'Use when the ratio is 3:15 and no space follows',
  'Use when the sources are C# and F# files',
  'Use when a path like a/b#c has no space before the hash',
  "'Use when scaffolding: quoted and safe'",
  '"Use when it\'s fine: double quoted"',
  "'Use when it''s fine: a doubled apostrophe'",
  '"Use when an escape \\" is legal"',
  "'Use when a comment follows the value' # kept under 1024",
  '"Use when a comment follows a double-quoted value" # note',
  'Use when nothing about the value is special',
  '-leading dash without a space is a plain string',
  '?leading question mark without a space is too',
  'Use when a colon:without a space is fine',
  "'true'",
  "'Yes'",
  "'123'",
  "'2024-01-01'",
  "'null'",
  "'~'",
  "'3.14'",
  'my-skill',
  'yes-no',
  'true-story',
  'on-demand',
  'null-safe',
  'v1.2.3',
  '2024-01',
  '12:60',
  '123-abc',
];

test('frontmatter parser flags every value YAML would not read as written', () => {
  const reasons = (value) =>
    parseFrontmatter(['---', `description: ${value}`, '---'].join('\n')).invalid.map((i) => i.reason);

  for (const [value, expected] of REJECTED) {
    const [first] = reasons(value);
    assert.ok(first, `not flagged: ${value}`);
    assert.match(first, expected, value);
  }

  // The other direction matters as much: over-rejecting would block a
  // legitimate description, so every accepted value is pinned too.
  for (const value of ACCEPTED) assert.deepEqual(reasons(value), [], value);
});

test('frontmatter parser decodes the value that loads, not the text on the line', () => {
  const read = (value) =>
    parseFrontmatter(['---', `description: ${value}`, '---'].join('\n')).fields.description;

  // check-portability measures length against this, so a doubled apostrophe and
  // an escape have to count once, the way the agent will see them.
  assert.equal(read("'It''s fine'"), "It's fine");
  assert.equal(read('"He said \\"hi\\""'), 'He said "hi"');
  assert.equal(read('"An em dash \\u2014 here"'), 'An em dash \u2014 here');
  assert.equal(read("'Use when quoted' # a comment"), 'Use when quoted');
  assert.equal(read('Use when plain'), 'Use when plain');
});

test('a rejected block is not measured, and a rejected value costs only its own key', () => {
  const skill = (frontmatter) => {
    const root = copyFixture('valid');
    const dir = path.join(root, 'plugins/demo-plugin/skills/demo-skill');
    writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n\nBody.\n`);
    return runScript('check-portability.mjs', root).output;
  };

  const long = `A${'x'.repeat(1100)}`;
  const fatal = skill(`name: broken: name\ndescription: ${long}`);
  assert.match(fatal, /an unquoted value cannot contain ": "/);
  assert.doesNotMatch(fatal, /keep it under/, 'a dropped block must not be measured');

  const lossy = skill('name: wrong-name\ndescription: #1 choice');
  assert.match(lossy, /reads as a comment/);
  assert.match(lossy, /does not match directory "demo-skill"/, 'the readable key is still checked');
  assert.doesNotMatch(lossy, /capital letter/, 'the unreadable key is not measured');

  const implicit = skill('name: true\ndescription: Yes');
  assert.match(implicit, /frontmatter line 2: an unquoted value reads as a boolean, not as text\. Quote it: name: '\.\.\.'/);
  assert.match(implicit, /frontmatter line 3: an unquoted value reads as a boolean, not as text\. Quote it: description: '\.\.\.'/);
  assert.doesNotMatch(implicit, /does not match directory/);

  const nonPortableBool = skill('name: demo-skill\ndescription: Valid.\ndisable-model-invocation: true');
  assert.match(
    nonPortableBool,
    /frontmatter key "disable-model-invocation" is understood by Claude Code and Cursor only — move it to a sidecar/,
  );
  assert.doesNotMatch(nonPortableBool, /Quote it: disable-model-invocation:/);
  assert.doesNotMatch(nonPortableBool, /reads as a boolean/);

  const nonPortableFatal = skill('name: demo-skill\ndescription: Valid.\ndisable-model-invocation: bad: value');
  assert.match(nonPortableFatal, /frontmatter line 4: an unquoted value cannot contain ": "/);
  assert.match(nonPortableFatal, /Quote it: disable-model-invocation: '\.\.\.'/);
});

test('frontmatter parser reports a repeated key instead of letting the last one win', () => {
  const parsed = parseFrontmatter(
    ['---', 'name: first', 'description: A description.', 'name: second', '---'].join('\n'),
  );
  // Both parsers throw on a duplicate mapping key and drop the block with it.
  assert.equal(parsed.invalid.length, 1);
  assert.equal(parsed.invalid[0].line, 4);
  assert.match(parsed.invalid[0].reason, /"name" is set twice/);
});

function sameScalar(actual, expected) {
  if (actual instanceof Date || expected instanceof Date) {
    return (
      actual instanceof Date && expected instanceof Date && actual.getTime() === expected.getTime()
    );
  }
  if (typeof actual !== typeof expected) return false;
  if (typeof actual === 'number' && Number.isNaN(actual) && Number.isNaN(expected)) return true;
  return actual === expected;
}

/**
 * The claim `scripts/lib/frontmatter.mjs` makes is that it reads a value the way
 * a YAML parser does. Here that is checked rather than asserted: every case in
 * the corpus is read by all four parser modes (`yaml` 1.1/1.2 and `js-yaml`
 * 1.1/1.2), and the reader has to flag exactly the values where at least one of
 * them disagrees with what it recorded.
 *
 * Skipped when the packages are absent — the `manifests` CI job runs with no
 * `npm install` on purpose, so this runs in the `prose` job, which installs.
 */
test('every rule agrees with yaml and js-yaml, in both directions', async (t) => {
  const parsers = [];
  for (const [name, loadParsers] of [
    [
      'yaml',
      (module) => {
        const parseDocument = module.parseDocument ?? module.default?.parseDocument;
        assert.equal(typeof parseDocument, 'function', 'yaml exposes no parseDocument()');
        const make = (options) => (text) => {
          const doc = parseDocument(text, options);
          if (doc.errors.length > 0) throw doc.errors[0];
          return doc.toJS();
        };
        return [
          ['yaml (1.2)', make(undefined)],
          ['yaml (1.1)', make({ schema: 'yaml-1.1' })],
        ];
      },
    ],
    [
      'js-yaml',
      (module) => {
        const load = module.load ?? module.default?.load;
        const yaml11Schema = module.YAML11_SCHEMA ?? module.default?.YAML11_SCHEMA;
        assert.equal(typeof load, 'function', 'js-yaml exposes no load()');
        assert.ok(yaml11Schema, 'js-yaml exposes no YAML11_SCHEMA');
        return [
          ['js-yaml (1.2)', (text) => load(text)],
          ['js-yaml (1.1)', (text) => load(text, { schema: yaml11Schema })],
        ];
      },
    ],
  ]) {
    try {
      const module = await import(name);
      parsers.push(...loadParsers(module));
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    }
  }

  if (parsers.length < 4) {
    return t.skip('yaml and js-yaml are not installed; run npm ci to check against them');
  }

  const THREW = Symbol('threw');
  const corpus = [
    ...REJECTED.map(([value]) => ['description', value]),
    ...IMPLICIT_BY_KEY,
    ...ACCEPTED.map((value) => ['description', value]),
  ];
  for (const [key, value] of corpus) {
    const parsed = parseFrontmatter(['---', `${key}: ${value}`, '---'].join('\n'));
    const recorded = parsed.fields[key];

    const disagreed = parsers.filter(([, parse]) => {
      let read;
      try {
        read = parse(`${key}: ${value}\n`)?.[key];
      } catch {
        read = THREW;
      }
      return !sameScalar(read, recorded);
    });

    if (disagreed.length === 0) {
      assert.deepEqual(
        parsed.invalid,
        [],
        `all parsers read ${key}: ${value} as recorded, but it is flagged`,
      );
    } else {
      const names = disagreed.map(([name]) => name).join(' and ');
      assert.ok(
        parsed.invalid.length > 0,
        `${names} disagree(s) about ${key}: ${value}, but it is accepted`,
      );
    }
  }
});

test('schema validator enforces the constructs the manifests rely on', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: { type: 'string', pattern: '^[a-z-]+$' },
      tags: { type: 'array', items: { type: 'string' }, uniqueItems: true },
      config: { type: 'object', minProperties: 1 },
    },
  };
  assert.deepEqual(validate(schema, { name: 'ok', tags: ['a', 'b'] }), []);
  assert.equal(validate(schema, {}).length, 1);
  assert.equal(validate(schema, { name: 'Bad' }).length, 1);
  assert.equal(validate(schema, { name: 'ok', extra: 1 }).length, 1);
  assert.equal(validate(schema, { name: 'ok', tags: ['a', 'a'] }).length, 1);
  assert.equal(validate(schema, { name: 'ok', config: {} }).length, 1);
});

test('an unimplemented schema keyword throws instead of passing silently', () => {
  assert.throws(
    () => validate({ type: 'object', properties: { a: { anyOf: [] } } }, { a: 1 }),
    /does not implement/,
  );
  assert.throws(
    () => validate({ type: 'object', properties: { count: { type: 'number', minimum: 1 } } }, {}),
    /schema at count uses "minimum".*does not implement/,
  );
  assert.throws(
    () =>
      validate(
        { type: 'object', properties: { counts: { type: 'array', items: { minimum: 1 } } } },
        { counts: [] },
      ),
    /schema at counts\[\] uses "minimum".*does not implement/,
  );
  assert.throws(
    () =>
      validate(
        { type: 'object', properties: { counts: { type: 'array', items: { minimum: 1 } } } },
        {},
      ),
    /schema at counts\[\] uses "minimum".*does not implement/,
  );
  assert.throws(
    () =>
      validate(
        {
          type: 'array',
          items: {
            type: 'object',
            properties: { nested: { type: 'array', items: { minimum: 0 } } },
          },
        },
        [],
      ),
    /schema at \[\]\.nested\[\] uses "minimum".*does not implement/,
  );
});

test('assertSupportedSchema rejects non-object schemas, non-boolean additionalProperties, and never caches failures', () => {
  const valid = {
    type: 'object',
    additionalProperties: false,
    properties: {
      count: { type: 'number' },
      flags: { type: 'array', items: false },
    },
  };
  assert.doesNotThrow(() => assertSupportedSchema(valid));
  assert.doesNotThrow(() => assertSupportedSchema(valid));

  assert.throws(() => assertSupportedSchema(null), /schema at \(root\) must be an object/);
  assert.throws(() => assertSupportedSchema([]), /schema at \(root\) must be an object/);
  assert.throws(
    () => assertSupportedSchema({ type: 'object', properties: { bad: true } }),
    /schema at bad must be an object/,
  );
  assert.throws(
    () => assertSupportedSchema({ type: 'object', additionalProperties: { type: 'string' } }),
    /schema at \(root\) uses non-boolean "additionalProperties"/,
  );
  assert.throws(
    () =>
      assertSupportedSchema({
        type: 'object',
        properties: { meta: { type: 'object', additionalProperties: { minimum: 1 } } },
      }),
    /schema at meta uses non-boolean "additionalProperties"/,
  );

  const invalid = { type: 'object', properties: { count: { minimum: 1 } } };
  assert.throws(() => assertSupportedSchema(invalid), /schema at count uses "minimum"/);
  assert.throws(() => assertSupportedSchema(invalid), /schema at count uses "minimum"/);
});

test('sync-manifests runs when invoked through a symlinked path', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gpk-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  const linkedScript = path.join(dir, 'sync-manifests.mjs');
  symlinkSync(path.join(SCRIPTS, 'sync-manifests.mjs'), linkedScript);

  assert.throws(
    () =>
      execFileSync('node', [linkedScript, '--root', fixture('invalid-meta'), '--check'], {
        encoding: 'utf8',
      }),
    (error) =>
      error.status === 1 &&
      /plugins\/broken-plugin\/plugin\.meta\.json/.test(`${error.stdout ?? ''}${error.stderr ?? ''}`),
  );
});

test('loadSchema rejects unimplemented keywords before validation and caches valid schemas', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gpk-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));

  const optionalPropSchema = path.join(dir, 'optional.schema.json');
  writeFileSync(
    optionalPropSchema,
    JSON.stringify({ type: 'object', properties: { count: { type: 'number', minimum: 1 } } }),
  );
  assert.throws(
    () => loadSchema(optionalPropSchema),
    /schema at count uses "minimum".*does not implement/,
  );
  assert.throws(
    () => loadSchema(optionalPropSchema),
    /schema at count uses "minimum".*does not implement/,
  );

  const itemsSchema = path.join(dir, 'items.schema.json');
  writeFileSync(
    itemsSchema,
    JSON.stringify({ type: 'object', properties: { counts: { type: 'array', items: { minimum: 1 } } } }),
  );
  assert.throws(
    () => loadSchema(itemsSchema),
    /schema at counts\[\] uses "minimum".*does not implement/,
  );

  const validSchema = path.join(dir, 'valid.schema.json');
  writeFileSync(
    validSchema,
    JSON.stringify({ type: 'object', properties: { count: { type: 'number' } } }),
  );
  const first = loadSchema(validSchema);
  rmSync(validSchema);
  assert.equal(loadSchema(validSchema), first);
});

test('semver comparison follows precedence rules for prereleases', () => {
  assert.equal(compareSemver('1.0.1', '1.0.0'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('0.9.9', '1.0.0'), -1);
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1);
  // Numeric identifiers compare numerically, so rc.10 outranks rc.9.
  assert.equal(compareSemver('1.0.0-rc.10', '1.0.0-rc.9'), 1);
  assert.equal(compareSemver('1.0.0-rc.2', '1.0.0-rc.10'), -1);
  // Numeric ranks below alphanumeric; a longer identifier list wins ties.
  assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1);
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha'), 1);
  // Build metadata never affects precedence.
  assert.equal(compareSemver('1.0.0+b2', '1.0.0+b1'), 0);
  assert.throws(() => compareSemver('1.0.0.5', '1.0.0'), /unparseable/);
});

/**
 * Runs check-version-bump against a throwaway git repository whose `main` commit holds
 * `baseFiles` and whose `HEAD` commit replaces the tracked tree with `headFiles`.
 */
function checkVersionBump(baseFiles, headFiles) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gpk-'));
  test.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  const writeTree = (files) => {
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(root, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  writeTree(baseFiles);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'change');
  for (const rel of Object.keys(baseFiles)) {
    if (!(rel in headFiles)) rmSync(path.join(root, rel), { force: true });
  }
  writeTree(headFiles);
  git('add', '-A');
  git('commit', '-q', '-m', 'change');
  return runScript('check-version-bump.mjs', root, '--base', 'main');
}

const DEMO_PLUGIN_BASE = {
  'plugins/demo/plugin.meta.json': JSON.stringify({ name: 'demo', version: '1.0.0' }),
  'plugins/demo/CHANGELOG.md': '# Changelog\n\n## [1.0.0]\n\n- Initial release.\n',
};

test('check-version-bump rejects a modified plugin whose plugin.meta.json is invalid JSON at HEAD', () => {
  const { code, output } = checkVersionBump(DEMO_PLUGIN_BASE, {
    ...DEMO_PLUGIN_BASE,
    'plugins/demo/plugin.meta.json': '{not valid json',
  });
  assert.equal(code, 1, output);
  assert.match(
    output,
    /plugins\/demo\/plugin\.meta\.json: plugin directory changed but plugin\.meta\.json is unreadable at HEAD/,
  );
});

test('check-version-bump rejects a modified plugin whose version key is removed at HEAD', () => {
  const { code, output } = checkVersionBump(DEMO_PLUGIN_BASE, {
    ...DEMO_PLUGIN_BASE,
    'plugins/demo/plugin.meta.json': JSON.stringify({ name: 'demo' }),
  });
  assert.equal(code, 1, output);
  assert.match(
    output,
    /plugins\/demo\/plugin\.meta\.json: plugin directory changed but plugin\.meta\.json is unreadable at HEAD/,
  );
});

test('check-version-bump rejects a modified plugin whose version is not a string at HEAD', () => {
  const { code, output } = checkVersionBump(DEMO_PLUGIN_BASE, {
    ...DEMO_PLUGIN_BASE,
    'plugins/demo/plugin.meta.json': JSON.stringify({ name: 'demo', version: 2 }),
  });
  assert.equal(code, 1, output);
  assert.match(
    output,
    /plugins\/demo\/plugin\.meta\.json: plugin directory changed but plugin\.meta\.json is unreadable at HEAD/,
  );
});

test('check-version-bump passes when a plugin directory is deleted', () => {
  const { code, output } = checkVersionBump(
    {
      ...DEMO_PLUGIN_BASE,
      'README.md': '# Plugins\n',
    },
    {
      'README.md': '# Plugins\n',
    },
  );
  assert.equal(code, 0, output);
  assert.match(output, /check-version-bump: ok/);
});

test('check-version-bump rejects a changed plugin whose plugin.meta.json is absent on both sides', () => {
  const { code, output } = checkVersionBump(
    { 'plugins/demo/README.md': '# Demo\n' },
    { 'plugins/demo/README.md': '# Demo updated\n' },
  );
  assert.equal(code, 1, output);
  assert.match(
    output,
    /plugins\/demo\/plugin\.meta\.json: plugin directory changed but plugin\.meta\.json is unreadable at HEAD/,
  );
});

test('check-version-bump rejects deleting only plugin.meta.json while other plugin files remain', () => {
  const { code, output } = checkVersionBump(DEMO_PLUGIN_BASE, {
    'plugins/demo/CHANGELOG.md': DEMO_PLUGIN_BASE['plugins/demo/CHANGELOG.md'],
  });
  assert.equal(code, 1, output);
  assert.match(
    output,
    /plugins\/demo\/plugin\.meta\.json: plugin directory changed but plugin\.meta\.json is unreadable at HEAD/,
  );
});

test('check-version-bump rejects a modified plugin whose version is whitespace-only at HEAD', () => {
  const { code, output } = checkVersionBump(DEMO_PLUGIN_BASE, {
    ...DEMO_PLUGIN_BASE,
    'plugins/demo/plugin.meta.json': JSON.stringify({ name: 'demo', version: '  ' }),
  });
  assert.equal(code, 1, output);
  assert.match(
    output,
    /plugins\/demo\/plugin\.meta\.json: plugin directory changed but plugin\.meta\.json is unreadable at HEAD/,
  );
});

test('check-version-bump rejects a modified plugin whose plugin.meta.json is empty at HEAD', () => {
  const { code, output } = checkVersionBump(DEMO_PLUGIN_BASE, {
    ...DEMO_PLUGIN_BASE,
    'plugins/demo/plugin.meta.json': '',
  });
  assert.equal(code, 1, output);
  assert.match(
    output,
    /plugins\/demo\/plugin\.meta\.json: plugin directory changed but plugin\.meta\.json is unreadable at HEAD/,
  );
});

test('check-version-bump reports an unparseable semver version with the manifest path', () => {
  const { code, output } = checkVersionBump(DEMO_PLUGIN_BASE, {
    ...DEMO_PLUGIN_BASE,
    'plugins/demo/plugin.meta.json': JSON.stringify({ name: 'demo', version: 'not-a-semver' }),
  });
  assert.equal(code, 1, output);
  assert.match(output, /plugins\/demo\/plugin\.meta\.json: unparseable version: not-a-semver/);
});
