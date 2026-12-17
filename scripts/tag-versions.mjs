#!/usr/bin/env node
/**
 * The tags a merged change of a plugin version owes (BCKLG-1297).
 *
 *   node scripts/tag-versions.mjs <before> <after> [--push] [--root <dir>]
 *
 * The version of a plugin is the one in `plugins/<name>/plugin.meta.json`; the tag `<name>/vX.Y.Z` says it is
 * released. For each plugin whose version is new or changed between <before> and <after> the script names that tag.
 * Without --push it only prints `tag <name>` for each. With --push it tags <after> and pushes each tag; a tag that
 * exists, here or on origin, is skipped and never moved. <after> has to be on origin/main. Every version is checked
 * before the first tag is made, so a bad manifest tags nothing.
 *
 * A version that no tag names and that is above the tags of its plugin is tagged even when <before> has it already:
 * a run of this script that was cancelled in the queue paid nothing, and this one pays it. A plugin that has no tag
 * at all was never released by this process: its unchanged version is not read as new.
 *
 * <before> that is not a commit here (the first push of a branch) or has no plugins: nothing is tagged; the whole
 * tree is not read as new.
 *
 * Exit: 0 done | 1 refused or failed | 2 wrong usage.
 */
import { execFileSync } from 'node:child_process';
import { compareSemver } from './lib/semver.mjs';
import { flagValue, hasFlag, resolveRoot } from './lib/util.mjs';

class Refused extends Error {}

function main(argv) {
  const push = hasFlag('--push', argv);
  const root = resolveRoot(argv);
  const rootValue = flagValue('--root', argv);
  const positional = argv.filter((arg, i) => arg !== '--push' && arg !== '--root' && argv[i - 1] !== '--root' && arg !== rootValue);
  if (positional.length !== 2) {
    console.error('usage: tag-versions.mjs <before> <after> [--push] [--root <dir>]');
    return 2;
  }
  const [before, after] = positional;

  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const succeeds = (...args) => {
    try {
      git(...args);
      return true;
    } catch {
      return false;
    }
  };
  const refuse = (message) => {
    throw new Refused(`tag-versions: ${message}`);
  };

  /** `{ name: version }` of the plugins of a revision. */
  const versions = (rev) => {
    const found = {};
    for (const entry of git('ls-tree', '--name-only', rev, 'plugins/').split('\n').filter(Boolean)) {
      const name = entry.replace(/^plugins\//, '');
      let meta;
      try {
        meta = JSON.parse(git('show', `${rev}:plugins/${name}/plugin.meta.json`));
      } catch {
        continue; // a directory that is no plugin
      }
      if (typeof meta.version === 'string') found[name] = meta.version;
    }
    return found;
  };

  // A run that GitHub dropped from the queue (one pending run is kept, the others are cancelled) leaves its versions
  // without a tag, and no later change of the same range names them. A version that did not change here is still owed
  // when it has no tag and is above every tag its plugin has.
  const owed = (name, version) => {
    if (succeeds('rev-parse', '-q', '--verify', `refs/tags/${name}/v${version}`)) return false;
    const tags = git('tag', '-l', `${name}/v[0-9]*.[0-9]*.[0-9]*`)
      .split('\n')
      .filter(Boolean)
      .map((tag) => tag.slice(name.length + 2))
      .filter((v) => /^\d+\.\d+\.\d+$/.test(v));
    if (tags.length === 0) return false;
    return tags.every((tag) => compareSemver(version, tag) > 0);
  };

  if (!succeeds('cat-file', '-e', `${after}^{commit}`)) refuse(`${after} is not a commit here`);
  if (!succeeds('cat-file', '-e', `${before}^{commit}`)) {
    console.log(`tag-versions: no previous revision at ${before}; nothing is tagged`);
    return 0;
  }
  const old = versions(before);
  if (Object.keys(old).length === 0) {
    console.log(`tag-versions: no plugin at ${before}; nothing is tagged`);
    return 0;
  }
  const now = versions(after);

  const tags = [];
  for (const [name, version] of Object.entries(now)) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) refuse(`${name}: '${version}' is not an X.Y.Z version`);
    if (old[name] === version && !owed(name, version)) continue;
    tags.push(`${name}/v${version}`);
  }

  if (push) {
    if (!succeeds('fetch', '-q', 'origin', 'main')) refuse('cannot fetch origin/main');
    if (!succeeds('merge-base', '--is-ancestor', after, 'origin/main')) refuse(`${after} is not on main; nothing is tagged`);
  }

  for (const tag of tags) {
    const exists = succeeds('rev-parse', '-q', '--verify', `refs/tags/${tag}`) || (push && git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`) !== '');
    if (exists) {
      console.log(`skip ${tag} (exists)`);
      continue;
    }
    console.log(`tag ${tag}`);
    if (push) {
      git('tag', tag, after);
      if (!succeeds('push', '-q', 'origin', `refs/tags/${tag}`)) refuse(`cannot push ${tag}`);
    }
  }
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Refused ? error.message : `tag-versions: ${error.message}`);
  process.exitCode = 1;
}
