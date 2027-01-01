#!/usr/bin/env node
/**
 * Release gate: touching a plugin without bumping its version silently reships
 * old behaviour under an unchanged version string, and Claude Code pins updates
 * to that string. Every plugin change must move `version` and land a CHANGELOG entry.
 *
 *   node scripts/check-version-bump.mjs --base origin/main
 */
import { execFileSync } from 'node:child_process';
import { changelogSection } from './lib/changelog.mjs';
import { compareSemver } from './lib/semver.mjs';
import { Reporter, flagValue, resolveRoot, run } from './lib/util.mjs';

run(() => {
  const root = resolveRoot();
  const reporter = new Reporter('check-version-bump');
  const base = baseRef();

  const changed = git(root, ['diff', '--name-only', `${base}...HEAD`])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const touched = new Set();
  for (const file of changed) {
    const match = /^plugins\/([^/]+)\//.exec(file);
    if (match) touched.add(match[1]);
  }

  if (touched.size === 0) {
    reporter.note('check-version-bump: no plugin changed');
    return reporter.finish(root);
  }

  for (const name of [...touched].sort()) {
    const metaPath = `plugins/${name}/plugin.meta.json`;
    const currentText = readFile(root, 'HEAD', metaPath);
    const previousText = readFile(root, base, metaPath);
    const current = currentText === null ? null : parseVersion(currentText);

    if (!current) {
      if (currentText !== null || previousText === null || hasFilesAtHead(root, `plugins/${name}/`)) {
        reporter.error(metaPath, 'plugin directory changed but plugin.meta.json is unreadable at HEAD');
      }
      continue;
    }

    const previous = previousText === null ? null : parseVersion(previousText);

    if (previous) {
      try {
        if (compareSemver(current, previous) <= 0) {
          reporter.error(metaPath, `version ${current} must be greater than ${previous} on ${base}`);
        }
      } catch (error) {
        reporter.error(metaPath, error.message);
        continue;
      }
    }

    const changelog = `plugins/${name}/CHANGELOG.md`;
    const entry = readFile(root, 'HEAD', changelog);
    if (!entry) {
      reporter.error(
        changelog,
        previous ? 'plugin changed without a CHANGELOG entry' : 'new plugin ships without a CHANGELOG',
      );
    } else if (!changelogSection(entry, current)) {
      reporter.error(
        changelog,
        `no "## [${current}]" section; the entry for ${current} is what the users of the plugin read`,
      );
    } else if (!changed.includes(changelog)) {
      reporter.error(changelog, `not touched, yet ${metaPath} moved to ${current}`);
    }
  }

  return reporter.finish(root);
});

function baseRef() {
  // flagValue throws on `--base` with no value, so a typo cannot silently fall
  // through to origin/main and compare against the wrong ref.
  return flagValue('--base') ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'origin/main');
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' });
}

/** True when `dir` still has at least one tracked file at `HEAD`. */
function hasFilesAtHead(root, dir) {
  return git(root, ['ls-tree', '-r', '--name-only', 'HEAD', '--', dir]).trim() !== '';
}

/** Version string from manifest JSON, or null when unparseable or missing a usable version. */
function parseVersion(text) {
  try {
    const version = JSON.parse(text)?.version;
    return typeof version === 'string' && version.trim() !== '' ? version : null;
  } catch {
    return null;
  }
}

/** File contents at a ref, or null when it is not there — the caller's "missing". */
function readFile(root, ref, file) {
  try {
    return git(root, ['show', `${ref}:${file}`]);
  } catch {
    return null;
  }
}

