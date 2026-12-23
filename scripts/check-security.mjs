#!/usr/bin/env node
/**
 * Plugins ship as source that agents execute on a developer's machine, so the
 * blast radius of a leaked token or a stray binary is the reviewer's laptop.
 *
 * Checks: file-type allowlist, no machine-specific absolute paths, and no
 * literal credentials in hook or MCP configuration, whether it is found by its
 * name or declared in `plugin.meta.json`.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { findRepeatedKeys, findSecrets } from './lib/secrets.mjs';
import {
  EXTENSIONLESS_NAMES,
  Reporter,
  gitIgnored,
  listPlugins,
  readJson,
  readText,
  resolveRoot,
  run,
  walk,
} from './lib/util.mjs';

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.mdc',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.txt',
  '.sh',
  '.bash',
  '.py',
  '.mjs',
  '.js',
  '.ts',
]);

const BINARY_EXTENSIONS = new Set(['.png', '.svg', '.jpg', '.jpeg']);

// Derived, never hand-copied: a text type added above must stay scannable.
const ALLOWED_EXTENSIONS = new Set([...TEXT_EXTENSIONS, ...BINARY_EXTENSIONS]);

const CONFIG_FILES = new Set(['hooks.json', '.mcp.json', 'mcp.json']);
const COMPONENT_KEYS = ['hooks', 'mcpServers'];
const HOME_PATH = /(?:^|[\s"'`=(])((?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[A-Za-z0-9._-]+)/g;

run(() => {
  const root = resolveRoot();
  const reporter = new Reporter('check-security');
  const pluginsDir = path.join(root, 'plugins');

  const files = walk(pluginsDir, () => true);
  const ignored = gitIgnored(root, files, reporter);
  const checkedByName = new Set();

  for (const file of files) {
    // Untracked local junk (.DS_Store, *.pyc) is not what this gate is about.
    if (ignored.has(file)) continue;

    const rel = path.relative(root, file);
    const ext = path.extname(file);
    const name = path.basename(file);

    if (ext ? !ALLOWED_EXTENSIONS.has(ext) : !EXTENSIONLESS_NAMES.has(name)) {
      reporter.error(
        rel,
        `${ext ? `file type "${ext}"` : `file "${name}"`} is not allowed inside plugins/ — ship source, not binaries`,
      );
      continue;
    }
    if (ext && !TEXT_EXTENSIONS.has(ext)) continue;

    const content = readText(file);
    for (const [, machinePath] of content.matchAll(HOME_PATH)) {
      reporter.error(rel, `machine-specific absolute path: ${machinePath}`);
    }

    if (CONFIG_FILES.has(name)) {
      checkConfigSecrets(rel, content, reporter);
      checkedByName.add(realpathSync.native(file));
    }
  }

  for (const [file, rel] of declaredConfigs(root, files, reporter)) {
    if (!checkedByName.has(file)) checkConfigSecrets(rel, readText(file), reporter);
  }

  return reporter.finish(root);
});

/**
 * The files that `components.hooks` and `components.mcpServers` of each plugin point at: the real
 * path of each, once, mapped to the path a report names. A declaration whose file cannot be checked
 * is reported. `walked` lists the files found under `plugins/`; a link among them does not vouch
 * for its target, which may be a file the checks skip.
 */
function declaredConfigs(root, walked, reporter) {
  const regular = new Set(
    walked.filter((file) => lstatSync(file).isFile()).map((file) => realpathSync.native(file)),
  );
  const configs = new Map();
  for (const { dir, metaFile } of listPlugins(root).plugins) {
    const rel = path.relative(root, metaFile);
    const components = readComponents(metaFile, rel, reporter);
    for (const key of COMPONENT_KEYS) {
      const value = components[key];
      if (value === undefined || value === null || value === '') continue;
      if (typeof value !== 'string') {
        reporter.error(rel, `components.${key} must be a path string or null`);
        continue;
      }
      const { file, problem } = resolveDeclared(root, dir, key, value, regular, reporter);
      if (problem) {
        reporter.error(rel, `components.${key} "${value}" ${problem}`);
        continue;
      }
      configs.set(file, path.relative(root, path.resolve(dir, value)));
    }
  }
  return configs;
}

/**
 * The `components` of a `plugin.meta.json`; empty when it declares none, or when it cannot be read,
 * which is reported. Neither the text of the file nor the parse error is printed: either may hold a
 * secret.
 */
function readComponents(metaFile, rel, reporter) {
  let meta;
  try {
    meta = readJson(metaFile);
  } catch {
    reporter.error(
      rel,
      'not valid JSON — rewrite it as plain JSON; the configs it declares are not checked',
    );
    return {};
  }
  const components = isObject(meta) ? (meta.components ?? {}) : null;
  if (!isObject(components)) {
    reporter.error(
      rel,
      'must be an object whose "components" is an object or null — ' +
        'rewrite it in that shape; the configs it declares are not checked',
    );
    return {};
  }
  return components;
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The real path of the file that `value`, declared under `components.<key>` by the plugin at `dir`,
 * names, or the `problem` that keeps it from being checked. `regular` holds the real paths of the
 * regular files under `plugins/`.
 */
function resolveDeclared(root, dir, key, value, regular, reporter) {
  const target = path.resolve(dir, value);
  if (!target.startsWith(dir + path.sep)) {
    return { problem: 'escapes the plugin directory — point it at a file inside the plugin' };
  }
  const stats = statEntry(target);
  if (!stats) {
    return { problem: `points at missing file — create it or set components.${key} to null` };
  }
  if (stats.isDirectory()) {
    return { problem: 'is a directory — point it at the config file itself' };
  }
  const file = realpathSync.native(target);
  const checkable =
    file.startsWith(realpathSync.native(dir) + path.sep) &&
    regular.has(file) &&
    gitIgnored(root, [file], reporter).size === 0;
  if (!checkable) {
    return {
      problem:
        'is not checked: the file is in node_modules, ignored by git or outside the plugin — ' +
        'declare a file of the plugin that git does not ignore',
    };
  }
  return { file };
}

/** What is at `target`, or undefined when nothing is, or when no file can have that name. */
function statEntry(target) {
  try {
    return statSync(target, { throwIfNoEntry: false });
  } catch (error) {
    if (error.code === 'ENAMETOOLONG' || error.code === 'ERR_INVALID_ARG_VALUE') return undefined;
    throw error;
  }
}

function checkConfigSecrets(rel, content, reporter) {
  let config;
  try {
    config = JSON.parse(content);
  } catch {
    // The parse error is not printed: it quotes the text, which may hold a secret.
    reporter.error(rel, 'not valid JSON — rewrite it as plain JSON; it is not checked for secrets');
    return;
  }
  for (const problem of [...findRepeatedKeys(content), ...findSecrets(config)]) {
    reporter.error(rel, problem);
  }
}
