/**
 * Rejects an SDK refresh that changes anything beyond dependency versions.
 *
 * The refresh job runs `expo install --fix` with dependency install scripts
 * disabled, but the refreshed `package.json` is still untrusted input. It may
 * only move the versions of dependency keys that already existed. Every other
 * top-level value is compared exactly, and every existing dependency spec must
 * be an exact or `^`/`~` registry semver: aliases, file/git/URL specs, `*`,
 * `x` and unbounded ranges are refused.
 *
 * The check also runs from the base checkout in a read-only job, using the
 * committed copy of this script, so a refreshed copy cannot rewrite the check.
 *
 * Usage:
 *   node scripts/check-refresh-diff.mjs
 *   node scripts/check-refresh-diff.mjs --self-test
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Dependency sections where existing version strings may change. */
export const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
  'resolutions',
];

/**
 * A strict semver 2.0.0 version, optionally behind `^` or `~`. It has no colon
 * or slash, so no alias, file, git or URL spec matches. Each version number
 * keeps to 15 digits, a safe integer: past that, npm's semver gives up and npm
 * reads the value as a dist-tag.
 */
const REGISTRY_RANGE =
  /^[~^]?(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*)?(?:\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?$/u;

/** The longest version npm's semver reads; a longer value is a dist-tag. */
const MAX_VERSION_LENGTH = 256;

/**
 * Whether a version is a registry range, rather than an alias, a remote or a
 * dist-tag.
 *
 * npm reads a value ending like a tarball file name as a file spec before it
 * tries semver, with the unescaped dot of its own pattern.
 *
 * @param {unknown} value - The dependency value.
 * @returns {boolean} True for a registry semver range.
 */
function isRegistryRange(value) {
  if (typeof value !== 'string' || value.length > MAX_VERSION_LENGTH) return false;
  if (/\.(?:tgz|tar.gz|tar)$/iu.test(value)) return false;
  return REGISTRY_RANGE.test(value);
}

/**
 * Compares a base and a refreshed package manifest.
 *
 * @param {Record<string, unknown>} base - The committed manifest.
 * @param {Record<string, unknown>} head - The refreshed manifest.
 * @returns {string[]} Every reason the refresh is not allowed.
 */
export function refreshProblems(base, head) {
  const problems = [];
  const baseKeys = Object.keys(base);
  const headKeys = Object.keys(head);
  for (const key of baseKeys) {
    if (!Object.hasOwn(head, key)) problems.push(`top-level ${key} must not be removed`);
  }
  for (const key of headKeys) {
    if (!Object.hasOwn(base, key)) problems.push(`top-level ${key} must not be added`);
  }

  for (const key of baseKeys) {
    if (!Object.hasOwn(head, key) || DEPENDENCY_SECTIONS.includes(key)) continue;
    if (JSON.stringify(base[key]) !== JSON.stringify(head[key])) {
      problems.push(`${key} must not change in an SDK refresh`);
    }
  }

  for (const section of DEPENDENCY_SECTIONS) {
    const before = base[section];
    const after = head[section];
    if (before === undefined && after === undefined) continue;
    if (!isRecord(before) || !isRecord(after)) {
      problems.push(`${section} must stay an object of version strings`);
      continue;
    }
    for (const name of Object.keys(after)) {
      if (!Object.hasOwn(before, name)) problems.push(`${section}.${name} must not be added`);
    }
    for (const name of Object.keys(before)) {
      if (!Object.hasOwn(after, name)) {
        problems.push(`${section}.${name} must not be removed`);
        continue;
      }
      if (!isRegistryRange(after[name])) {
        problems.push(`${section}.${name} must be a registry semver range`);
      }
    }
  }
  return problems;
}

/**
 * Whether a value is a plain object.
 * @param {unknown} value - The value.
 * @returns {boolean} True for a non-array object.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Proves the check catches each mutation it exists for.
 * @returns {void}
 */
function selfTest() {
  const base = {
    name: 'app',
    engines: { node: '22' },
    scripts: { test: 'jest' },
    'lint-staged': { '*.ts': 'eslint' },
    dependencies: { expo: '~57.0.1', react: '19.0.0' },
  };
  const good = structuredClone(base);
  good.dependencies.expo = '~57.0.2';
  if (refreshProblems(base, good).length > 0) throw new Error('a version bump was refused');
  const longest = `1.0.0-${'a'.repeat(250)}`;
  for (const version of [
    '~57.0.2-rc.1',
    '57.0.2-tgz',
    '57.0.2-a.tgz1',
    '^0.86.3',
    '1.0.0-0',
    '1.0.0-x-y.0',
    '1.0.0+build.01',
    '999999999999999.0.0',
    longest,
  ]) {
    const fine = { ...good, dependencies: { ...good.dependencies, expo: version } };
    if (refreshProblems(base, fine).length > 0) throw new Error(`${version} was refused`);
  }

  const bad = [
    ['a changed script', { ...good, scripts: { test: 'jest --watch' } }],
    ['a changed lint-staged', { ...good, 'lint-staged': { '*.ts': 'true' } }],
    ['an added dependency', { ...good, dependencies: { ...good.dependencies, left: '1.0.0' } }],
    ['a removed dependency', { ...good, dependencies: { expo: good.dependencies.expo } }],
    ['a changed packageManager', { ...good, packageManager: 'npm@11' }],
    ['a changed top-level key', { ...good, engines: { node: '24' } }],
    ['an unknown top-level key', { ...good, type: 'module' }],
    ['an alias spec', { ...good, dependencies: { ...good.dependencies, expo: 'npm:evil@1.0.0' } }],
    ['a file spec', { ...good, dependencies: { ...good.dependencies, expo: 'file:../x' } }],
    ['a git spec', { ...good, dependencies: { ...good.dependencies, expo: 'github:x/y' } }],
    ['a url spec', { ...good, dependencies: { ...good.dependencies, expo: 'https://x/y.tgz' } }],
    ['an unbounded wildcard', { ...good, dependencies: { ...good.dependencies, expo: '*' } }],
    ['an x range', { ...good, dependencies: { ...good.dependencies, expo: '57.x' } }],
    ['an unbounded range', { ...good, dependencies: { ...good.dependencies, expo: '>=57.0.0' } }],
    ...['1.0.0-a.tgz', '~1.0.0+a.tar', '^1.0.0-a.tar.gz', '1.0.0-a.tarXgz', '1.0.0-A.TGZ'].map(
      (version) => [
        `a tarball file named ${version}`,
        { ...good, dependencies: { ...good.dependencies, expo: version } },
      ],
    ),
    ...[
      '01.0.0',
      '~01.2.3',
      '1.0.0-01',
      '1.0.0-.a',
      '1.0.0-a..b',
      '1.0.0-a.',
      '1.0.0+.a',
      '9999999999999999.0.0',
      '1.9999999999999999.0',
      '1.0.9999999999999999',
      `${longest}a`,
    ].map((version) => [
      `${version.slice(0, 20)}, which semver does not read as a version`,
      { ...good, dependencies: { ...good.dependencies, expo: version } },
    ]),
    [
      'a prototype-chain key',
      { ...good, dependencies: { ...good.dependencies, constructor: '1' } },
    ],
    [
      'a non-string version',
      { ...good, dependencies: { ...good.dependencies, expo: { version: '1' } } },
    ],
  ];
  for (const [label, fixture] of bad) {
    if (refreshProblems(base, fixture).length === 0) {
      throw new Error(`the refresh check did not refuse ${label}`);
    }
  }
}

/**
 * Whether this file is the process entry point.
 * @returns {boolean} True when run as a CLI, false when imported.
 */
function isMain() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  if (process.argv.includes('--self-test')) {
    selfTest();
    console.log('refresh diff self-test: every bad fixture was refused');
  } else {
    const base = JSON.parse(
      execFileSync('git', ['show', 'HEAD:package.json'], { encoding: 'utf8' }),
    );
    const head = JSON.parse(readFileSync('package.json', 'utf8'));
    const problems = refreshProblems(base, head);
    if (problems.length > 0) {
      console.error('The SDK refresh changes more than dependency versions:');
      for (const problem of problems) console.error(`  - ${problem}`);
      process.exitCode = 1;
    } else {
      console.log('The SDK refresh only moves existing dependency versions.');
    }
  }
}
