#!/usr/bin/env node
/**
 * Asserts that `package-lock.json` only resolves packages from the public npm
 * registry.
 *
 * Why this exists: developer machines here sit behind a corporate npm mirror
 * (`packagefeedproxy.microsoft.io`), and running `npm install` with that mirror
 * configured bakes internal Azure Artifacts URLs (`*.pkgs.visualstudio.com`)
 * into every `resolved` field. That is bad twice over — CI and external
 * contributors cannot reach those hosts, and a public repository should never
 * advertise internal infrastructure.
 *
 * The fix is to rewrite those hosts back to the public registry:
 *
 *     npm run lint:lockfile -- --fix
 *
 * That only edits the `resolved` field. Versions and `integrity` hashes are
 * untouched, and `integrity` is content-addressed, so the next `npm ci`
 * cryptographically proves each rewritten URL serves the very same tarball.
 *
 * Local installs keep using the mirror because npm's `replace-registry-host`
 * default rewrites public-registry hosts to whatever registry is configured.
 *
 * Run with `--json` to emit a machine-readable summary instead of a report.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCKFILE = join(REPO_ROOT, 'package-lock.json');

/** Only tarballs served by the public npm registry are allowed in the lockfile. */
const ALLOWED_PREFIX = 'https://registry.npmjs.org/';

/** Azure Artifacts serves npm upstreams under `<feed path>/npm/registry/<name>`. */
const MIRROR_PREFIX = /^https:\/\/[^/]+\/\S*?\/npm\/registry\//;

/**
 * The base lockfile's package names, used to allow an existing alias.
 *
 * In a pull-request merge checkout HEAD already contains the lockfile under
 * test, so the base-relative rules are inert there. They bite in the SDK
 * refresh verify job, which applies the two-file patch to the base commit.
 *
 * @returns The base `packages` object, or an empty one outside a repository.
 */
function basePackages() {
  try {
    const base = JSON.parse(
      execFileSync('git', ['show', 'HEAD:package-lock.json'], { encoding: 'utf8' }),
    );
    return base.packages ?? {};
  } catch {
    return {};
  }
}

/**
 * Collects every lockfile entry that is not a registry tarball with a matching
 * name and a sha512 integrity hash.
 *
 * A non-https `resolved` (git+, file:, http:) is rejected rather than skipped:
 * a refresh can rewrite the lockfile, and only a registry URL lets `npm ci`
 * prove the tarball against its integrity value.
 *
 * @param lockfile Parsed `package-lock.json` contents.
 * @param base - The base lockfile packages, for existing aliases.
 * @returns One entry per offending package, in lockfile order.
 */
function findForeignResolutions(lockfile, base = basePackages()) {
  const offenders = [];
  for (const [path, entry] of Object.entries(lockfile.packages ?? {})) {
    if (path === '') continue;
    if (entry?.link === true || entry?.inBundle === true) {
      const baseEntry = base[path];
      if (baseEntry?.link !== true && baseEntry?.inBundle !== true) {
        offenders.push({ path, host: entry.link === true ? 'new-link' : 'new-bundled' });
      }
      continue;
    }
    const resolved = entry?.resolved;
    if (resolved === undefined) {
      offenders.push({ path, host: 'missing-resolved' });
      continue;
    }
    if (typeof resolved !== 'string' || resolved.includes('..') || resolved.includes('%')) {
      offenders.push({ path, host: 'malformed' });
      continue;
    }
    let url;
    try {
      url = new URL(resolved);
    } catch {
      offenders.push({ path, host: 'malformed' });
      continue;
    }
    if (url.origin !== 'https://registry.npmjs.org' || url.search !== '' || url.hash !== '') {
      offenders.push({
        path,
        host: url.origin === 'https://registry.npmjs.org' ? 'unsafe-url' : url.host,
      });
      continue;
    }
    const pathName = path.split('node_modules/').pop() ?? path;
    const aliasAllowed =
      typeof entry.name === 'string' && base[path]?.name === entry.name && entry.name !== pathName;
    if (typeof entry.name === 'string' && entry.name !== pathName && !aliasAllowed) {
      offenders.push({ path, host: 'name-mismatch' });
      continue;
    }
    const name = aliasAllowed ? entry.name : pathName;
    const shortName = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name;
    const expected = `${name}/-/${shortName}-${String(entry.version)}.tgz`;
    if (typeof entry.version !== 'string' || url.pathname.slice(1) !== expected) {
      offenders.push({ path, host: 'version-mismatch' });
    }
    if (typeof entry.integrity !== 'string' || !entry.integrity.startsWith('sha512-')) {
      offenders.push({ path, host: 'missing-integrity' });
    }
  }
  return offenders;
}

/**
 * Rewrites mirror-hosted `resolved` URLs back to the public npm registry.
 *
 * @param lockfile Parsed `package-lock.json` contents, mutated in place.
 * @returns Number of entries rewritten.
 */
function rewriteToPublicRegistry(lockfile) {
  let rewritten = 0;
  for (const entry of Object.values(lockfile.packages ?? {})) {
    const resolved = entry?.resolved;
    if (typeof resolved !== 'string' || resolved.startsWith(ALLOWED_PREFIX)) continue;
    if (!MIRROR_PREFIX.test(resolved)) continue;
    entry.resolved = resolved.replace(MIRROR_PREFIX, ALLOWED_PREFIX);
    rewritten += 1;
  }
  return rewritten;
}

/**
 * Prints a human-readable failure report grouped by offending host.
 *
 * @param offenders Entries returned by {@link findForeignResolutions}.
 */
function report(offenders) {
  const byHost = new Map();
  for (const { host, path } of offenders) {
    byHost.set(host, [...(byHost.get(host) ?? []), path]);
  }
  console.error(`package-lock.json resolves ${offenders.length} package(s) off the registry:`);
  for (const [host, paths] of [...byHost].sort((a, b) => b[1].length - a[1].length)) {
    console.error(`  ${host}  (${paths.length}) e.g. ${paths[0]}`);
  }
  console.error('\nRewrite them back to the public registry:');
  console.error('  npm run lint:lockfile -- --fix');
}

/**
 * Proves each rejected lockfile shape is caught.
 * @returns {void}
 */
function selfTest() {
  const base = { 'node_modules/@scope/alias': { name: 'a' } };
  const good = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
    integrity: 'sha512-x',
  };
  const alias = {
    'node_modules/@scope/alias': { ...good, name: 'a' },
  };
  const cases = [
    ['registry', { 'node_modules/a': good }, 0],
    ['existing alias', alias, 0],
    [
      'existing link',
      { 'node_modules/a': { link: true } },
      0,
      { 'node_modules/a': { link: true } },
    ],
    ['new link', { 'node_modules/a': { link: true } }, 1],
    ['new bundled entry', { 'node_modules/a': { inBundle: true } }, 1],
    ['new alias', { 'node_modules/@scope/new': { ...good, name: 'a' } }, 1],
    ['git+ssh', { 'node_modules/a': { ...good, resolved: 'git+ssh://git@github.com/x/y.git' } }, 1],
    ['file', { 'node_modules/a': { ...good, resolved: 'file:../a' } }, 1],
    [
      'http',
      { 'node_modules/a': { ...good, resolved: 'http://registry.npmjs.org/a/-/a-1.0.0.tgz' } },
      1,
    ],
    [
      'dot segment',
      {
        'node_modules/a': {
          ...good,
          resolved: 'https://registry.npmjs.org/react/../a/-/a-1.0.0.tgz',
        },
      },
      1,
    ],
    [
      'percent',
      {
        'node_modules/a': {
          ...good,
          resolved: 'https://registry.npmjs.org/a/%2e%2e/x/-/x-1.0.0.tgz',
        },
      },
      1,
    ],
    [
      'name mismatch',
      { 'node_modules/a': { ...good, resolved: 'https://registry.npmjs.org/b/-/b-1.0.0.tgz' } },
      1,
    ],
    [
      'version mismatch',
      { 'node_modules/a': { ...good, resolved: 'https://registry.npmjs.org/a/-/a-0.9.0.tgz' } },
      1,
    ],
    [
      'scoped registry',
      {
        'node_modules/@s/p': {
          ...good,
          resolved: 'https://registry.npmjs.org/@s/p/-/p-1.0.0.tgz',
        },
      },
      0,
    ],
    [
      'scoped short name mismatch',
      {
        'node_modules/@s/p': {
          ...good,
          resolved: 'https://registry.npmjs.org/@s/p/-/q-1.0.0.tgz',
        },
      },
      1,
    ],
    ['missing resolved', { 'node_modules/a': { integrity: 'sha512-x' } }, 1],
    ['sha1 integrity', { 'node_modules/a': { ...good, integrity: 'sha1-x' } }, 1],
    [
      'missing integrity',
      { 'node_modules/a': { version: good.version, resolved: good.resolved } },
      1,
    ],
  ];
  for (const [label, packages, expected, caseBase = base] of cases) {
    const found = findForeignResolutions({ packages }, caseBase);
    if (found.length !== expected) {
      throw new Error(
        `lockfile self-test ${JSON.stringify(label)} found ${found.length}, expected ${expected}`,
      );
    }
  }
}

/**
 * Entry point: validates the lockfile and sets the process exit code.
 *
 * @returns Nothing; exits non-zero when the lockfile is not portable.
 */
function main() {
  if (process.argv.includes('--self-test')) {
    selfTest();
    console.log('lint:lockfile self-test: every rejected shape was caught');
    return;
  }
  const lockfile = JSON.parse(readFileSync(LOCKFILE, 'utf8'));

  if (process.argv.includes('--fix')) {
    const rewritten = rewriteToPublicRegistry(lockfile);
    if (rewritten > 0) writeFileSync(LOCKFILE, `${JSON.stringify(lockfile, undefined, 2)}\n`);
    console.log(`lint:lockfile --fix - rewrote ${rewritten} resolution(s) to ${ALLOWED_PREFIX}`);
  }

  const offenders = findForeignResolutions(lockfile);

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ offenders: offenders.length, entries: offenders }, undefined, 2));
  } else if (offenders.length > 0) {
    report(offenders);
  } else {
    const total = Object.keys(lockfile.packages ?? {}).length;
    console.log(`lint:lockfile - OK, all resolutions on ${ALLOWED_PREFIX} (${total} entries).`);
  }

  process.exitCode = offenders.length > 0 ? 1 : 0;
}

main();
