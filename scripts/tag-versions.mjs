#!/usr/bin/env node
/**
 * The tags a merged change of a plugin version owes (BCKLG-1297).
 *
 *   node scripts/tag-versions.mjs <before> <after> [--push] [--root <dir>]
 *
 * The version of a plugin is the one in `plugins/<name>/plugin.meta.json`; the tag `<name>/vX.Y.Z` says it is
 * released. For each plugin whose version is new or changed between <before> and <after> the script names that tag:
 * `tag <name>/vX.Y.Z`, or `skip <name>/vX.Y.Z (exists)` when the tag exists and holds that version. Without --push it
 * only prints. With --push it tags <after> and pushes each tag, and <after> has to be on origin/main. A tag that
 * exists is never moved.
 *
 * Every version is checked before the first tag is made, so a refused version tags nothing, and one run names every
 * such reason. Refused: a version that is not X.Y.Z; a changed version that is not above the previous X.Y.Z one, or is
 * below a tag of its plugin in the history of <after>; and a tag of a changed version that holds another version or no
 * readable manifest, or whose commit cannot be fetched. When a version changed, the run reads the tags here and on
 * origin, with or without --push, and judges the one on origin where a name is in both. It refuses when it cannot read
 * the tags of origin or the history is shallow.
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
import { flagValue, hasFlag, Reporter, resolveRoot } from './lib/util.mjs';

const VERSION = /^\d+\.\d+\.\d+$/;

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

  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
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

  /** The version in the manifest of a plugin at a revision, or null when there is no readable one. */
  const versionAt = (rev, name) => {
    try {
      const { version } = JSON.parse(git('show', `${rev}:plugins/${name}/plugin.meta.json`));
      return typeof version === 'string' ? version : null;
    } catch {
      return null;
    }
  };

  /** `{ name: version }` of the plugins of a revision; a directory without a readable version is no plugin. */
  const versions = (rev) => {
    const found = {};
    for (const entry of git('ls-tree', '--name-only', rev, 'plugins/').split('\n').filter(Boolean)) {
      const name = entry.replace(/^plugins\//, '');
      const version = versionAt(rev, name);
      if (version !== null) found[name] = version;
    }
    return found;
  };

  /** The `X.Y.Z` of each of `tags` that releases the plugin: `<name>/vX.Y.Z` and nothing else. */
  const releasesOf = (name, tags) =>
    tags
      .filter((tag) => tag.startsWith(`${name}/v`))
      .map((tag) => tag.slice(name.length + 2))
      .filter((v) => VERSION.test(v));

  // A run that GitHub dropped from the queue (one pending run is kept, the others are cancelled) leaves its versions
  // without a tag, and no later change of the same range names them. A version that did not change here is still owed
  // when it has no tag and is above every tag its plugin has.
  const owed = (name, version) => {
    if (succeeds('rev-parse', '-q', '--verify', `refs/tags/${name}/v${version}`)) return false;
    const released = releasesOf(name, git('tag', '-l', `${name}/v*`).split('\n'));
    if (released.length === 0) return false;
    return released.every((other) => compareSemver(version, other) > 0);
  };

  /** `name -> commit` of the tags of a repository: the peeled `^{}` line of an annotated tag follows its own. */
  const tagsOf = (repository) => {
    const found = new Map();
    for (const line of git('ls-remote', '--tags', repository).split('\n').filter(Boolean)) {
      const [sha, ref] = line.split('\t');
      found.set(ref.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, ''), sha);
    }
    return found;
  };

  /** The tags here and on origin. Under one name origin wins: what it holds is what gets published. */
  const knownTags = () => {
    let onOrigin;
    try {
      onOrigin = tagsOf('origin');
    } catch {
      refuse('cannot read the tags of origin, so no version can be checked; nothing is tagged');
    }
    return new Map([...tagsOf('.'), ...onOrigin]);
  };

  /**
   * Why the existing tag of a changed version does not stand for it, or null when it holds that version. A commit that
   * is not here is fetched as objects only: a local tag made by this run would change what a later run reads.
   */
  const tagProblem = (tag, commit, name, version) => {
    if (!succeeds('cat-file', '-e', `${commit}^{commit}`) && !succeeds('fetch', '-q', '--no-tags', 'origin', `refs/tags/${tag}`)) {
      return `cannot fetch the commit of tag ${tag} from origin, so its version is not checked; check the tag on origin and run again`;
    }
    const held = versionAt(commit, name);
    if (held === null) return `tag ${tag} has no readable plugin manifest and is not moved; raise the version in a new pull request`;
    if (held !== version) return `tag ${tag} holds version ${held}, not ${version}, and is not moved; raise the version in a new pull request`;
    return null;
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

  const changed = Object.keys(now).some((name) => old[name] !== now[name]);
  const tags = changed ? knownTags() : new Map();
  if (changed && git('rev-parse', '--is-shallow-repository') === 'true') {
    refuse('the history is shallow, so the released tags cannot be checked; fetch the full history (git fetch --unshallow) and run again');
  }
  const history = new Set(changed ? git('rev-list', after).split('\n') : []);
  const inHistory = [...tags].filter(([, commit]) => history.has(commit)).map(([tag]) => tag);

  const problems = new Reporter('tag-versions');
  const actions = [];
  for (const name of Object.keys(now).sort()) {
    const version = now[name];
    const problem = (message) => problems.error(`plugins/${name}/plugin.meta.json`, message);
    if (!VERSION.test(version)) {
      problem(`${name} '${version}' is not an X.Y.Z version; write it as X.Y.Z in a new pull request`);
      continue;
    }
    const tag = `${name}/v${version}`;
    const previous = old[name];
    if (previous === version) {
      if (owed(name, version)) actions.push({ tag, exists: null });
      continue;
    }
    if (previous && VERSION.test(previous) && compareSemver(version, previous) <= 0) {
      problem(`${name} ${version} is not above the previous ${previous}; raise the version in a new pull request`);
    }
    const highest = releasesOf(name, inHistory).sort(compareSemver).at(-1);
    if (highest && compareSemver(version, highest) < 0) {
      problem(`${name} ${version} is below the released tag ${name}/v${highest}; raise the version above ${highest} in a new pull request`);
    }
    const commit = tags.get(tag);
    const reason = commit && tagProblem(tag, commit, name, version);
    if (reason) problem(reason);
    actions.push({ tag, exists: commit !== undefined });
  }

  if (push && !succeeds('fetch', '-q', 'origin', 'main')) refuse('cannot fetch origin/main');
  const offMain = push && !succeeds('merge-base', '--is-ancestor', after, 'origin/main');
  if (offMain) console.error(`tag-versions: ${after} is not on main; nothing is tagged`);
  if (problems.failed) return problems.finish(root);
  if (offMain) return 1;

  for (const { tag, exists } of actions) {
    if (exists ?? (push && git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`) !== '')) {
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
