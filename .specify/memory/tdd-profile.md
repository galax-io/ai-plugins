---
detected_at: 64f7cd9
ecosystems: [nodejs]
default: nodejs
stacks:
  nodejs:
    cwd: .
    runner: node:test
    single: null
    file: 'node --test {file}'
    suite: npm test
    watch: null
    coverage: 'node --test --experimental-test-coverage "tests/**/*.test.mjs"'
    mutation: null
    acceptance: null
    property: null
    approval: null
    contract: null
    test_glob: "tests/**/*.test.mjs"
    exemplar:
      unit: tests/checks.test.mjs
      acceptance: tests/release.test.mjs
    helpers: []
verified: [file, suite, coverage]
suite_baseline: green
suite_seconds: 6
---

# TDD Stack Profile

## Conventions to match

- Tests are ESM `.test.mjs` files under `tests/`, run with Node 22+ built-in `node:test` and `node:assert/strict` (no third-party test or assertion dependency).
- `tests/checks.test.mjs` covers unit tests for `scripts/lib/` helpers (`semver.mjs`, `frontmatter.mjs`, `schema.mjs`, `markdown.mjs`, `secrets.mjs`) as well as subprocess CLI checks against `tests/fixtures/` via `runScript` and `copyFixture`.
- `tests/release.test.mjs` covers end-to-end CLI/git release and version-bump behavior using temporary git repositories (`gitFixture`) and a stubbed `gh` binary (`fakeGh`) on `PATH`.
- New or changed rules in `scripts/` must land with fixture cases under `tests/fixtures/` and assertions checking error messages (naming the offending file and fix), not only exit codes.
- Reusable fixture trees live in `tests/fixtures/` (`valid`, `invalid-frontmatter`, `invalid-json`, `invalid-meta`, `invalid-security`, `orphan-reference`, `undeclared-skills`). Test helpers (`runScript`, `copyFixture`, `gitFixture`, `fakeGh`) are defined locally inside the test files rather than in a shared helper module.
- Exemplars to imitate: `tests/checks.test.mjs` for unit and check-script tests, `tests/release.test.mjs` for end-to-end CLI/git acceptance tests.

## Notes and constraints

- **`single` is `null`:** `node --test --test-name-pattern="^nonexistent_test_xyz_123$" tests/checks.test.mjs` was verified and exited `0` (`tests 1, pass 1, fail 0`) because `node --test` treats a pattern matching zero subtests inside a file as passing the file itself. The TDD loop must run whole test files via `file` (`node --test {file}`).
- **Dependency-free baseline vs `npm ci`:** On a clean clone without `node_modules/`, `npm test` runs 38 tests in ~5.5s with 37 passing and 1 test skipped (`every rule agrees with yaml and js-yaml, in both directions` skips when `yaml` and `js-yaml` are absent, matching the `manifests` CI job). After `npm ci --no-audit --no-fund`, all 38 tests pass in ~5.6s (`prose` CI job). Do not leave `node_modules/` committed or untracked in git.
- **Repository gates alongside tests:** `npm run check` runs `scripts/check-all.mjs` (manifest sync, security, portability, links) on Node built-ins alone. With `npm ci`, CI also runs `npm run format:check`, `npm run lint:md`, and `npm run spell`.
- **Unverified / absent capabilities:**
  - `watch: null` — `node --test --watch` is an interactive long-running process and was not verified as a non-terminating loop command.
  - `mutation: null` — no mutation testing tool is installed in `package.json` or `package-lock.json` (ecosystem default: StrykerJS). Use deliberate-mutant spot checks during verification.
  - `acceptance: null` — `evals/run.mjs` invokes live `claude`/`codex` CLIs against external APIs/credentials and is not hermetic; deterministic CLI acceptance tests live in `tests/release.test.mjs`.
  - `property: null` — no property-based testing library is installed in `package.json` or `package-lock.json` (ecosystem default: `fast-check`).
  - `approval: null`, `contract: null` — no approval/snapshot or contract-testing tool is configured.
