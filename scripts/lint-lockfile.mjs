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
 *
 * Run with `--registry` to also read, from the public registry, the manifest of
 * every entry whose version, tarball, hash or shrinkwrap flag differs from the
 * base lockfile, and fail unless it carries the published hash and shrinkwrap
 * flag.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

/**
 * The lockfile in the working directory, not beside this script, so a copy run
 * from another folder still checks the checkout's lockfile.
 */
const LOCKFILE = join(process.cwd(), 'package-lock.json');

/** Only tarballs served by the public npm registry are allowed in the lockfile. */
const ALLOWED_PREFIX = 'https://registry.npmjs.org/';

/** Azure Artifacts serves npm upstreams under `<feed path>/npm/registry/<name>`. */
const MIRROR_PREFIX = /^https:\/\/[^/]+\/\S*?\/npm\/registry\//;

/**
 * The base lockfile's package names, used to allow an existing alias.
 *
 * In a pull-request merge checkout HEAD already contains the lockfile under
 * test, so the base-relative rules are inert there. They bite only where a
 * patch is applied on top of the base commit.
 *
 * @returns The base `packages` object, or an empty one outside a repository.
 */
function basePackages() {
  try {
    const base = JSON.parse(
      execFileSync('git', ['show', 'HEAD:package-lock.json'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
    return base.packages ?? {};
  } catch {
    return {};
  }
}

/** One sha512 hash and nothing else, so npm cannot fall back to a weaker one. */
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/u;

/**
 * One part of a package name, in the URL-safe characters npm allows and never
 * starting with a dot, so npm cannot read the folder as a git, file or URL spec.
 */
const SEGMENT = String.raw`[A-Za-z0-9_~-][A-Za-z0-9._~-]*`;

/** One package folder name, scoped or not. */
const FOLDER = String.raw`(?:@${SEGMENT}/)?${SEGMENT}`;

/**
 * A strict semver 2.0.0 version, which cannot add a path to the tarball URL.
 * Each version number keeps to 15 digits, a safe integer.
 */
const SEMVER =
  /^(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*)?(?:\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?$/u;

/** A package installed under `node_modules`, at any depth, and nowhere else. */
const PACKAGE_PATH = new RegExp(
  String.raw`^node_modules/${FOLDER}(?:/node_modules/${FOLDER})*$`,
  'u',
);

/**
 * Every field npm writes on a package entry. `npm ci` trusts some lockfile
 * fields over the tarball's own `package.json` (a `scripts` field here runs as
 * an install script), so any other field fails.
 */
const ENTRY_FIELDS = new Set([
  'acceptDependencies',
  'bin',
  'bundleDependencies',
  'cpu',
  'dependencies',
  'deprecated',
  'dev',
  'devOptional',
  'engines',
  'extraneous',
  'funding',
  'hasInstallScript',
  'hasShrinkwrap',
  'inBundle',
  'integrity',
  'libc',
  'license',
  'link',
  'name',
  'optional',
  'optionalDependencies',
  'os',
  'peer',
  'peerDependencies',
  'peerDependenciesMeta',
  'resolved',
  'version',
  'workspaces',
]);

/** A package name as a dependency key: npm places it at `node_modules/<name>`. */
const DEPENDENCY_NAME = new RegExp(String.raw`^${FOLDER}$`, 'u');

/** The entry fields that map package names to the specs npm resolves them by. */
const SPEC_FIELDS = [
  'acceptDependencies',
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
];

/** An alias to a registry package: the package, then the range or tag after it. */
const ALIAS_SPEC = new RegExp(String.raw`^npm:(${FOLDER})(?:@(.*))?$`, 'u');

/**
 * Anything npm-package-arg routes away from the registry: a leading dot, a
 * protocol, host or drive colon, a path or git-host slash, or a tarball name.
 * The dot in `tar.gz` is a wildcard on purpose: npm 10's npm-package-arg has
 * the same pattern, so it reads a tag such as `release.tarXgz` as a file.
 */
const NON_REGISTRY_SPEC = /^\.|[:/\\]|\.(?:tgz|tar.gz|tar)$/iu;

/**
 * Whether npm resolves a dependency spec from the registry: a version, range,
 * tag or alias of one. A spec the locked entry does not satisfy makes `npm ci`
 * fetch a replacement, and it then checks only the version, so a URL, git or
 * file spec would install code from outside the registry.
 *
 * @param spec The spec from a dependency map.
 * @returns Whether it can only resolve from the registry.
 */
function isRegistrySpec(spec) {
  if (typeof spec !== 'string') return false;
  const alias = ALIAS_SPEC.exec(spec);
  return !NON_REGISTRY_SPEC.test(alias === null ? spec : (alias[2] ?? ''));
}

/**
 * The aliases some entries declare, each as the dependency name and the
 * package it names.
 *
 * @param entries Lockfile entries.
 * @returns Each pair as `<name> <package>`.
 */
function aliasPairs(entries) {
  const pairs = new Set();
  for (const entry of entries) {
    for (const field of SPEC_FIELDS) {
      const specs = entry?.[field];
      if (typeof specs !== 'object' || specs === null) continue;
      for (const [name, spec] of Object.entries(specs)) {
        const alias = typeof spec === 'string' ? ALIAS_SPEC.exec(spec) : null;
        if (alias !== null) pairs.add(`${name} ${alias[1]}`);
      }
    }
  }
  return pairs;
}

/**
 * Whether an entry names a package through an alias the base lockfile never
 * declared. `npm ci` fetches a replacement for a dependency its locked entry
 * does not satisfy and checks only the version, so a new alias could put
 * another package, and the lockfile that package ships, at a checked path.
 *
 * @param entry The lockfile entry.
 * @param known The base lockfile's alias pairs.
 * @returns Whether one of its aliases is new.
 */
function hasNewAlias(entry, known) {
  return [...aliasPairs([entry])].some((pair) => !known.has(pair));
}

/**
 * Whether an entry maps a dependency to anything but a registry spec, or keeps
 * a dependency map npm would read as something other than names to specs.
 *
 * @param entry The lockfile entry.
 * @returns Whether npm could resolve one of its dependencies off the registry.
 */
function hasForeignSpec(entry) {
  return SPEC_FIELDS.some((field) => {
    const specs = entry?.[field];
    if (specs === undefined) return false;
    if (typeof specs !== 'object' || specs === null || Array.isArray(specs)) return true;
    return Object.entries(specs).some(
      ([name, spec]) => !DEPENDENCY_NAME.test(name) || !isRegistrySpec(spec),
    );
  });
}

/**
 * The package name npm gives a folder: the folder itself, or the scope folder
 * above it and the folder.
 *
 * @param path A lockfile key under `node_modules`.
 * @returns The package name.
 */
function folderName(path) {
  const [parent, folder] = path.split('/').slice(-2);
  return parent.startsWith('@') ? `${parent}/${folder}` : folder;
}

/**
 * Why npm would read the lockfile other than through a v3 `packages` map with
 * a root entry: npm resolves an older lockfile from its `dependencies`, which
 * the checks below never see.
 *
 * @param lockfile Parsed `package-lock.json` contents.
 * @returns The problem, or `undefined` for a v3 lockfile.
 */
function shapeProblem(lockfile) {
  if (lockfile?.lockfileVersion !== 3) return 'unsupported-lockfile-version';
  if (lockfile.dependencies !== undefined) return 'legacy-dependencies';
  const { packages } = lockfile;
  const hasRoot = typeof packages === 'object' && packages !== null && Object.hasOwn(packages, '');
  return hasRoot ? undefined : 'missing-root-package';
}

/**
 * The packages an entry bundles, as text to compare: npm reads only a list.
 *
 * @param entry A lockfile entry, if any.
 * @returns The list as JSON, `[]` when the entry bundles nothing.
 */
function bundleList(entry) {
  const list = entry?.bundleDependencies;
  return Array.isArray(list) ? JSON.stringify(list) : '[]';
}

/**
 * Whether a link, bundled, bundling or shrinkwrapped entry is the one the base
 * lockfile already had: it keeps its kind, its bundle list, its target and its
 * hash. npm installs a shrinkwrapped package's own nested lockfile, which this
 * check never reads, and takes each package a parent's `bundleDependencies`
 * names from that parent's tarball instead of the package's own locked one.
 *
 * @param entry The lockfile entry.
 * @param baseEntry The base entry at the same path, if any.
 * @returns Whether it is unchanged in kind.
 */
function sameLocalEntry(entry, baseEntry) {
  return (
    entry.link === baseEntry?.link &&
    entry.inBundle === baseEntry?.inBundle &&
    entry.hasShrinkwrap === baseEntry?.hasShrinkwrap &&
    bundleList(entry) === bundleList(baseEntry) &&
    entry.resolved === baseEntry?.resolved &&
    entry.integrity === baseEntry?.integrity
  );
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
  const shape = shapeProblem(lockfile);
  if (shape !== undefined) return [{ path: '', host: shape }];
  const offenders = [];
  const knownAliases = aliasPairs(Object.values(base));
  for (const [path, entry] of Object.entries(lockfile.packages)) {
    if (path === '') continue;
    if (!PACKAGE_PATH.test(path)) {
      offenders.push({ path, host: 'not-a-package-path' });
      continue;
    }
    const unknown = Object.keys(entry ?? {}).filter((field) => !ENTRY_FIELDS.has(field));
    if (unknown.length > 0) {
      offenders.push({ path, host: `unknown-field ${unknown.join(',')}` });
      continue;
    }
    if (hasForeignSpec(entry)) {
      offenders.push({ path, host: 'non-registry-dependency' });
      continue;
    }
    if (hasNewAlias(entry, knownAliases)) {
      offenders.push({ path, host: 'new-alias-dependency' });
      continue;
    }
    const baseEntry = Object.hasOwn(base, path) ? base[path] : undefined;
    if (Boolean(entry?.link) || Boolean(entry?.inBundle)) {
      if (!sameLocalEntry(entry, baseEntry)) {
        offenders.push({ path, host: entry.link ? 'new-link' : 'new-bundled' });
      }
      continue;
    }
    if (Boolean(entry?.hasShrinkwrap) && !sameLocalEntry(entry, baseEntry)) {
      offenders.push({ path, host: 'new-shrinkwrap' });
      continue;
    }
    if (bundleList(entry) !== '[]' && !sameLocalEntry(entry, baseEntry)) {
      offenders.push({ path, host: 'new-bundle-declaration' });
      continue;
    }
    const resolved = entry?.resolved;
    if (resolved === undefined) {
      offenders.push({ path, host: 'missing-resolved' });
      continue;
    }
    if (
      typeof resolved !== 'string' ||
      resolved.includes('..') ||
      resolved.includes('%') ||
      resolved.includes('\\')
    ) {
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
    const pathName = folderName(path);
    const aliasAllowed =
      typeof entry.name === 'string' && baseEntry?.name === entry.name && entry.name !== pathName;
    if (typeof entry.name === 'string' && entry.name !== pathName && !aliasAllowed) {
      offenders.push({ path, host: 'name-mismatch' });
      continue;
    }
    const name = aliasAllowed ? entry.name : pathName;
    const shortName = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name;
    const expected = `${name}/-/${shortName}-${String(entry.version)}.tgz`;
    if (
      typeof entry.version !== 'string' ||
      !SEMVER.test(entry.version) ||
      resolved !== `${ALLOWED_PREFIX}${expected}`
    ) {
      offenders.push({ path, host: 'not-the-tarball-url' });
    }
    if (typeof entry.integrity !== 'string' || !SHA512.test(entry.integrity)) {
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
 * A run of seven `<`, `=`, `>` or `|` anywhere in the file. npm reads a lockfile
 * holding runs of the first three as a git merge conflict and merges its two
 * sides, so it would install from entries `JSON.parse` never shows this check.
 * npm never writes such a run, so any one fails closed.
 */
const CONFLICT_MARKER = /([<=>|])\1{6}/u;

/**
 * Lints the lockfile's raw text, first rejecting text npm would parse
 * differently from `JSON.parse`.
 *
 * @param text Raw `package-lock.json` contents.
 * @param base - The base lockfile packages, for existing aliases.
 * @returns One entry per offending package, in lockfile order.
 */
function findLockfileProblems(text, base = basePackages()) {
  if (CONFLICT_MARKER.test(text)) return [{ path: 'package-lock.json', host: 'conflict-marker' }];
  return findForeignResolutions(JSON.parse(text), base);
}

/** The install facts a changed entry is re-checked on against the registry. */
const INSTALL_FIELDS = ['version', 'resolved', 'integrity', 'hasShrinkwrap'];

/** How many registry reads run at once. */
const REGISTRY_READERS = 8;

/** How long one registry read may take before it fails closed. */
const REGISTRY_TIMEOUT_MS = 30_000;

/**
 * The registry entries whose install facts differ from the base lockfile.
 * Links and bundled entries are left out: npm fetches neither, and both must
 * already match the base.
 *
 * @param packages A lockfile `packages` map that passed the offline checks.
 * @param base The base lockfile packages.
 * @returns The path, registry name and version of each changed entry.
 */
function changedRegistryEntries(packages, base) {
  const changed = [];
  for (const [path, entry] of Object.entries(packages)) {
    if (path === '' || Boolean(entry.link) || Boolean(entry.inBundle)) continue;
    const baseEntry = Object.hasOwn(base, path) ? base[path] : undefined;
    if (INSTALL_FIELDS.every((field) => entry[field] === baseEntry?.[field])) continue;
    const { resolved, version } = entry;
    const name = resolved.slice(ALLOWED_PREFIX.length, resolved.lastIndexOf('/-/'));
    changed.push({ path, name, version });
  }
  return changed;
}

/**
 * Why a changed entry is not what the registry published. `npm ci` re-resolves
 * a package whose hash it cannot match from the registry, keeping its version
 * but taking the registry's own shrinkwrap flag, and then installs the nested
 * lockfile that package ships. The published hash rules that out.
 *
 * @param entry The lockfile entry.
 * @param manifest The registry's manifest for that version, if it has one.
 * @returns The problem, or `undefined` when the entry matches.
 */
function manifestProblem(entry, manifest) {
  if (typeof manifest !== 'object' || manifest === null) return 'registry-unavailable';
  if (manifest.dist?.integrity !== entry.integrity) return 'registry-integrity';
  if (Boolean(manifest._hasShrinkwrap) !== Boolean(entry.hasShrinkwrap)) {
    return 'registry-shrinkwrap';
  }
  return undefined;
}

/**
 * Reads one version's manifest from the public registry.
 *
 * @param name The package name.
 * @param version The exact version.
 * @returns The manifest, or `undefined` when the registry has none.
 */
async function readPublishedManifest(name, version) {
  const response = await fetch(`${ALLOWED_PREFIX}${name}/${version}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  });
  return response.ok ? response.json() : undefined;
}

/**
 * Checks every changed registry entry against the manifest the registry
 * published for it. A read that fails counts as a mismatch.
 *
 * @param packages A lockfile `packages` map that passed the offline checks.
 * @param base The base lockfile packages.
 * @param read Reads one version's manifest; the public registry by default.
 * @returns One entry per mismatched package, by path.
 */
async function findRegistryMismatches(packages, base, read = readPublishedManifest) {
  const queue = changedRegistryEntries(packages, base);
  const offenders = [];
  const reader = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      let manifest;
      try {
        manifest = await read(next.name, next.version);
      } catch {
        manifest = undefined;
      }
      const host = manifestProblem(packages[next.path], manifest);
      if (host !== undefined) offenders.push({ path: next.path, host });
    }
  };
  await Promise.all(Array.from({ length: REGISTRY_READERS }, reader));
  return offenders.sort((a, b) => a.path.localeCompare(b.path));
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
  console.error(`package-lock.json has ${offenders.length} package(s) it cannot trust:`);
  for (const [host, paths] of [...byHost].sort((a, b) => b[1].length - a[1].length)) {
    console.error(`  ${host}  (${paths.length}) e.g. ${paths[0]}`);
  }
  console.error('\nRewrite mirror hosts back to the public registry:');
  console.error('  npm run lint:lockfile -- --fix');
  console.error('Any other reason needs the lockfile regenerated and its diff reviewed.');
}

/**
 * Proves each rejected lockfile shape is caught.
 * @returns {Promise<void>}
 */
async function selfTest() {
  const base = { 'node_modules/@scope/alias': { name: 'a' } };
  const good = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz',
    integrity: `sha512-${'A'.repeat(86)}==`,
  };
  const alias = {
    'node_modules/@scope/alias': { ...good, name: 'a' },
  };
  const v3 = (packages) => ({ lockfileVersion: 3, packages: { '': { name: 'app' }, ...packages } });
  const cases = [
    ['registry', v3({ 'node_modules/a': good }), 0],
    [
      'every field npm writes',
      v3({
        'node_modules/a': {
          ...good,
          acceptDependencies: {},
          bin: {},
          bundleDependencies: [],
          cpu: [],
          dependencies: {},
          deprecated: 'x',
          dev: true,
          devOptional: true,
          engines: {},
          extraneous: true,
          funding: {},
          hasInstallScript: true,
          hasShrinkwrap: true,
          libc: [],
          license: 'MIT',
          name: 'a',
          optional: true,
          optionalDependencies: {},
          os: [],
          peer: true,
          peerDependencies: {},
          peerDependenciesMeta: {},
          workspaces: [],
        },
      }),
      0,
      { 'node_modules/a': { ...good, hasShrinkwrap: true } },
    ],
    [
      'registry specs',
      v3({
        'node_modules/a': {
          ...good,
          dependencies: { b: '^1.0.0', '@s/c': '>=1 <2 || 3.x', d: 'latest', e: '*', f: '' },
          optionalDependencies: { g: '1.0.0' },
          peerDependencies: { h: '~2.0.0-rc.1' },
          acceptDependencies: { i: 'npm:@s/i@^1.0.0', j: 'npm:j' },
        },
      }),
      0,
      { 'node_modules/z': { dependencies: { i: 'npm:@s/i@^2.0.0', j: 'npm:j@1' } } },
    ],
    ...SPEC_FIELDS.map((field) => [
      `a new alias in ${field}`,
      v3({ 'node_modules/a': { ...good, [field]: { victim: 'npm:evil@1.0.0' } } }),
      1,
    ]),
    ...[
      ['an existing alias name pointed at another package', { b: 'npm:evil@^1.0.0' }, 1],
      ['an existing alias target under another name', { victim: 'npm:c@^1.0.0' }, 1],
      ['an existing alias with a new range', { b: 'npm:c@^2.0.0' }, 0],
    ].map(([label, dependencies, expected]) => [
      label,
      v3({ 'node_modules/a': { ...good, dependencies } }),
      expected,
      {
        'node_modules/x': { dependencies: null, peerDependencies: 'npm:evil' },
        'node_modules/z': { dependencies: { b: 'npm:c@^1.0.0' } },
      },
    ]),
    ...[
      'https://evil.example/b-1.0.0.tgz',
      'file:b',
      'attacker/evil',
      'a\\b',
      '.1',
      'b.tgz',
      'b.tar.gz',
      'b.tarXgz',
      'b.TAR',
      'npm:b@attacker/evil',
      'npm:b@.1',
      'npm:../b@1.0.0',
      1,
    ].map((spec) => [
      `dependency spec ${JSON.stringify(spec)}`,
      v3({ 'node_modules/a': { ...good, dependencies: { b: spec } } }),
      1,
    ]),
    ...['acceptDependencies', 'optionalDependencies', 'peerDependencies'].map((field) => [
      `${field} on a URL`,
      v3({ 'node_modules/a': { ...good, [field]: { b: 'https://evil.example/b.tgz' } } }),
      1,
    ]),
    ...[['latest'], 'latest', null].map((specs) => [
      `dependency map given as ${JSON.stringify(specs)}`,
      v3({ 'node_modules/a': { ...good, dependencies: specs } }),
      1,
    ]),
    [
      'dependency name that climbs out',
      v3({ 'node_modules/a': { ...good, dependencies: { '../b': '1.0.0' } } }),
      1,
    ],
    [
      'existing bundled entry depending on a URL',
      v3({
        'node_modules/a': { inBundle: true, dependencies: { b: 'https://evil.example/b.tgz' } },
      }),
      1,
      { 'node_modules/a': { inBundle: true } },
    ],
    ['new shrinkwrap', v3({ 'node_modules/a': { ...good, hasShrinkwrap: true } }), 1],
    [
      'registry entry that gains a bundle declaration',
      v3({
        'node_modules/a': { ...good, bundleDependencies: ['b'] },
        'node_modules/a/node_modules/b': {
          ...good,
          resolved: 'https://registry.npmjs.org/b/-/b-1.0.0.tgz',
        },
      }),
      1,
      { 'node_modules/a': good },
    ],
    [
      'existing bundle declaration',
      v3({ 'node_modules/a': { ...good, bundleDependencies: ['b'] } }),
      0,
      { 'node_modules/a': { ...good, bundleDependencies: ['b'] } },
    ],
    [
      'registry entry that gains a shrinkwrap',
      v3({ 'node_modules/a': { ...good, hasShrinkwrap: true } }),
      1,
      { 'node_modules/a': good },
    ],
    [
      'existing shrinkwrap',
      v3({ 'node_modules/a': { ...good, hasShrinkwrap: true } }),
      0,
      { 'node_modules/a': { ...good, hasShrinkwrap: true } },
    ],
    [
      'shrinkwrap moved to another tarball',
      v3({ 'node_modules/a': { ...good, hasShrinkwrap: true } }),
      1,
      {
        'node_modules/a': { ...good, integrity: `sha512-${'B'.repeat(86)}==`, hasShrinkwrap: true },
      },
    ],
    ['existing alias', v3(alias), 0],
    [
      'existing link',
      v3({ 'node_modules/a': { link: true, resolved: 'modules/a' } }),
      0,
      { 'node_modules/a': { link: true, resolved: 'modules/a' } },
    ],
    [
      'existing bundled entry',
      v3({ 'node_modules/a': { inBundle: true } }),
      0,
      { 'node_modules/a': { inBundle: true } },
    ],
    [
      'install script on a registry entry',
      v3({ 'node_modules/a': { ...good, scripts: { postinstall: 'id' } } }),
      1,
    ],
    [
      'native build switch on a registry entry',
      v3({ 'node_modules/a': { ...good, gypfile: true } }),
      1,
    ],
    [
      'install script on an existing bundled entry',
      v3({ 'node_modules/a': { inBundle: true, scripts: { preinstall: 'id' } } }),
      1,
      { 'node_modules/a': { inBundle: true } },
    ],
    [
      'bundled entry that gains a foreign tarball',
      v3({ 'node_modules/a': { inBundle: true, resolved: 'https://evil.example/a.tgz' } }),
      1,
      { 'node_modules/a': { inBundle: true } },
    ],
    [
      'bundled entry that gains a hash',
      v3({ 'node_modules/a': { inBundle: true, integrity: good.integrity } }),
      1,
      { 'node_modules/a': { inBundle: true } },
    ],
    [
      'scope named node_modules borrowing another tarball',
      v3({ 'node_modules/@node_modules/a': good }),
      1,
      {},
    ],
    [
      'scope named node_modules with its own tarball',
      v3({
        'node_modules/@node_modules/a': {
          ...good,
          resolved: 'https://registry.npmjs.org/@node_modules/a/-/a-1.0.0.tgz',
        },
      }),
      0,
      {},
    ],
    ['new link', v3({ 'node_modules/a': { link: true } }), 1],
    ['new bundled entry', v3({ 'node_modules/a': { inBundle: true } }), 1],
    [
      'bundled entry turned into a link',
      v3({ 'node_modules/a': { link: true } }),
      1,
      { 'node_modules/a': { inBundle: true } },
    ],
    [
      'bundled entry that gains a link',
      v3({ 'node_modules/a': { inBundle: true, link: true } }),
      1,
      { 'node_modules/a': { inBundle: true } },
    ],
    [
      'link moved to another folder',
      v3({ 'node_modules/a': { link: true, resolved: '../../elsewhere' } }),
      1,
      { 'node_modules/a': { link: true, resolved: 'modules/a' } },
    ],
    ['new alias', v3({ 'node_modules/@scope/new': { ...good, name: 'a' } }), 1],
    [
      'alias through a prototype key',
      v3({
        constructor: {
          ...good,
          name: 'Object',
          resolved: 'https://registry.npmjs.org/Object/-/Object-1.0.0.tgz',
        },
      }),
      1,
      {},
    ],
    [
      'git+ssh',
      v3({ 'node_modules/a': { ...good, resolved: 'git+ssh://git@github.com/x/y.git' } }),
      1,
    ],
    ['file', v3({ 'node_modules/a': { ...good, resolved: 'file:../a' } }), 1],
    [
      'http',
      v3({ 'node_modules/a': { ...good, resolved: 'http://registry.npmjs.org/a/-/a-1.0.0.tgz' } }),
      1,
    ],
    [
      'dot segment',
      v3({
        'node_modules/a': {
          ...good,
          resolved: 'https://registry.npmjs.org/react/../a/-/a-1.0.0.tgz',
        },
      }),
      1,
    ],
    [
      'percent',
      v3({
        'node_modules/a': {
          ...good,
          resolved: 'https://registry.npmjs.org/a/%2e%2e/x/-/x-1.0.0.tgz',
        },
      }),
      1,
    ],
    [
      'name mismatch',
      v3({ 'node_modules/a': { ...good, resolved: 'https://registry.npmjs.org/b/-/b-1.0.0.tgz' } }),
      1,
    ],
    ...['01.0.0', '1.0.0-01', '1.0.0-.alpha'].map((version) => [
      `non-semver version ${version}`,
      v3({
        'node_modules/a': {
          ...good,
          version,
          resolved: `https://registry.npmjs.org/a/-/a-${version}.tgz`,
        },
      }),
      1,
    ]),
    [
      'semver prerelease and build',
      v3({
        'node_modules/a': {
          ...good,
          version: '1.0.0-rc.1+build.5',
          resolved: 'https://registry.npmjs.org/a/-/a-1.0.0-rc.1+build.5.tgz',
        },
      }),
      0,
    ],
    [
      'version mismatch',
      v3({ 'node_modules/a': { ...good, resolved: 'https://registry.npmjs.org/a/-/a-0.9.0.tgz' } }),
      1,
    ],
    [
      'scoped registry',
      v3({
        'node_modules/@s/p': {
          ...good,
          resolved: 'https://registry.npmjs.org/@s/p/-/p-1.0.0.tgz',
        },
      }),
      0,
    ],
    [
      'scoped short name mismatch',
      v3({
        'node_modules/@s/p': {
          ...good,
          resolved: 'https://registry.npmjs.org/@s/p/-/q-1.0.0.tgz',
        },
      }),
      1,
    ],
    ['missing resolved', v3({ 'node_modules/a': { integrity: good.integrity } }), 1],
    ['sha1 integrity', v3({ 'node_modules/a': { ...good, integrity: 'sha1-x' } }), 1],
    ['short sha512', v3({ 'node_modules/a': { ...good, integrity: 'sha512-x' } }), 1],
    [
      'sha512 beside a weaker hash',
      v3({ 'node_modules/a': { ...good, integrity: `sha512- sha1-${'A'.repeat(27)}=` } }),
      1,
    ],
    [
      'weaker hash before sha512',
      v3({ 'node_modules/a': { ...good, integrity: `sha1-${'A'.repeat(27)}= ${good.integrity}` } }),
      1,
    ],
    [
      'sha512 followed by another hash',
      v3({ 'node_modules/a': { ...good, integrity: `${good.integrity} sha1-${'A'.repeat(27)}=` } }),
      1,
    ],
    [
      'missing integrity',
      v3({ 'node_modules/a': { version: good.version, resolved: good.resolved } }),
      1,
    ],
    ['v1 lockfile', { lockfileVersion: 1, dependencies: { a: good } }, 1],
    [
      'v2 lockfile',
      { ...v3({ 'node_modules/a': good }), lockfileVersion: 2, dependencies: { a: good } },
      1,
    ],
    [
      'v2 lockfile without dependencies',
      { ...v3({ 'node_modules/a': good }), lockfileVersion: 2 },
      1,
    ],
    ['legacy dependencies beside packages', { ...v3({}), dependencies: { a: good } }, 1],
    ['no packages', { lockfileVersion: 3 }, 1],
    ['no root entry', { lockfileVersion: 3, packages: { 'node_modules/a': good } }, 1],
    ['packages not an object', { lockfileVersion: 3, packages: [] }, 1],
    ['package outside node_modules', v3({ 'scripts/node_modules/a': good }), 1],
    ['package path that climbs out', v3({ '../outside/node_modules/a': good }), 1],
    ...['gist:x', 'a@1.0.0', 'git@127.0.0.1:evil', String.raw`x\..\..\evil/node_modules/a`].map(
      (folder) => [
        `package folder ${folder}`,
        v3({
          [`node_modules/${folder}`]: {
            ...good,
            resolved: `https://registry.npmjs.org/${folder.split('/').pop()}/-/${folder.split('/').pop()}-1.0.0.tgz`,
          },
        }),
        1,
        {},
      ],
    ),
    [
      'version with a slash',
      v3({
        'node_modules/a': {
          ...good,
          version: '1.0.0/deadbeef',
          resolved: 'https://registry.npmjs.org/a/-/a-1.0.0/deadbeef.tgz',
        },
      }),
      1,
    ],
    [
      'package folder starting with a dot',
      v3({
        'node_modules/.a': { ...good, resolved: 'https://registry.npmjs.org/.a/-/.a-1.0.0.tgz' },
      }),
      1,
    ],
    [
      'package scope starting with a dot',
      v3({
        'node_modules/@.s/a': {
          ...good,
          resolved: 'https://registry.npmjs.org/@.s/a/-/a-1.0.0.tgz',
        },
      }),
      1,
    ],
    [
      'credentials in the url',
      v3({
        'node_modules/a': { ...good, resolved: 'https://u:p@registry.npmjs.org/a/-/a-1.0.0.tgz' },
      }),
      1,
    ],
    [
      'explicit port',
      v3({
        'node_modules/a': { ...good, resolved: 'https://registry.npmjs.org:443/a/-/a-1.0.0.tgz' },
      }),
      1,
    ],
    [
      'backslash after the host',
      v3({
        'node_modules/a': { ...good, resolved: 'https://registry.npmjs.org\\a/-/a-1.0.0.tgz' },
      }),
      1,
    ],
    ['link given as a number', v3({ 'node_modules/a': { ...good, link: 1 } }), 1],
    ['bundled given as a number', v3({ 'node_modules/a': { ...good, inBundle: 1 } }), 1],
    ...['/../../b/-/b-1.0.0', '/%2e%2e/%2e%2e/b/-/b-1.0.0', '\\b', '?x', '#x'].map((tail) => [
      `version ending ${tail}`,
      v3({
        'node_modules/a': {
          ...good,
          version: `1.0.0${tail}`,
          resolved: `https://registry.npmjs.org/a/-/a-1.0.0${tail}.tgz`,
        },
      }),
      1,
    ]),
  ];
  for (const [label, lockfile, expected, caseBase = base] of cases) {
    const found = findForeignResolutions(lockfile, caseBase);
    if (found.length !== expected) {
      throw new Error(
        `lockfile self-test ${JSON.stringify(label)} found ${found.length}, expected ${expected}`,
      );
    }
  }
  const conflicted = [
    '{',
    '  "lockfileVersion": 3,',
    '  "packages": {',
    '    "": { "license": "<<<<<<<" },',
    `    "node_modules/a": ${JSON.stringify({ ...good, resolved: 'https://evil.example/a.tgz' })},`,
    '    "": { "license": "=======" },',
    `    "node_modules/a": ${JSON.stringify(good)},`,
    '    "": { "license": ">>>>>>>" },',
    '    "": { "name": "app" }',
    '  }',
    '}',
  ].join('\n');
  const withLicense = (license) =>
    JSON.stringify(v3({ 'node_modules/a': { ...good, license } }), undefined, 2);
  const textCases = [
    ['plain text', JSON.stringify(v3({ 'node_modules/a': good }), undefined, 2), 0],
    ['conflict markers npm would merge', conflicted, 1],
    ...['<', '=', '>', '|'].map((mark) => [`a run of ${mark}`, withLicense(mark.repeat(7)), 1]),
    ['six marker characters', withLicense('======'), 0],
  ];
  for (const [label, text, expected] of textCases) {
    const found = findLockfileProblems(text, base);
    if (found.length !== expected) {
      throw new Error(
        `lockfile self-test ${JSON.stringify(label)} found ${found.length}, expected ${expected}`,
      );
    }
  }
  const bumped = {
    version: '1.0.1',
    resolved: 'https://registry.npmjs.org/a/-/a-1.0.1.tgz',
    integrity: `sha512-${'B'.repeat(86)}==`,
  };
  const published = (integrity, extra = {}) => ({ dist: { integrity }, ...extra });
  const registryCases = [
    ['an unchanged entry is not read', { 'node_modules/a': good }, {}, 0],
    [
      'a bump the registry published',
      { 'node_modules/a': bumped },
      { 'a@1.0.1': published(bumped.integrity) },
      0,
    ],
    [
      'a bump with a hash the registry never published',
      { 'node_modules/a': bumped },
      { 'a@1.0.1': published(good.integrity) },
      1,
    ],
    [
      'a bump hiding a published shrinkwrap',
      { 'node_modules/a': bumped },
      { 'a@1.0.1': published(bumped.integrity, { _hasShrinkwrap: true }) },
      1,
    ],
    ['a version the registry lacks', { 'node_modules/a': bumped }, {}, 1],
    ['a registry that cannot be read', { 'node_modules/a': bumped }, 'unreachable', 1],
    ['a manifest with no dist', { 'node_modules/a': bumped }, { 'a@1.0.1': {} }, 1],
    [
      'a new hash on the same version',
      { 'node_modules/a': { ...good, integrity: bumped.integrity } },
      { 'a@1.0.0': published(good.integrity) },
      1,
    ],
    [
      'a new version on the same tarball',
      { 'node_modules/a': { ...good, version: '1.0.1' } },
      { 'a@1.0.0': published(good.integrity) },
      1,
    ],
    [
      'a gained shrinkwrap flag',
      { 'node_modules/a': { ...good, hasShrinkwrap: true } },
      { 'a@1.0.0': published(good.integrity) },
      1,
    ],
    [
      'a moved tarball',
      { 'node_modules/a': { ...good, resolved: 'https://registry.npmjs.org/c/-/c-1.0.0.tgz' } },
      {},
      1,
    ],
    ['a new path', { 'node_modules/a': good, 'node_modules/b/node_modules/a': good }, {}, 1],
    [
      'a scoped package read by its full name',
      {
        'node_modules/@s/x': { ...good, resolved: 'https://registry.npmjs.org/@s/x/-/x-1.0.0.tgz' },
      },
      { '@s/x@1.0.0': published(good.integrity) },
      0,
    ],
    [
      'a scoped package whose name is a dash',
      {
        'node_modules/@s/-': { ...good, resolved: 'https://registry.npmjs.org/@s/-/-/--1.0.0.tgz' },
      },
      { '@s/-@1.0.0': published(good.integrity) },
      0,
    ],
    [
      'an alias read by the package it names',
      { 'node_modules/@scope/alias': { ...bumped, name: 'a' } },
      { 'a@1.0.1': published(bumped.integrity) },
      0,
    ],
    [
      'links, bundled entries and the root are not read',
      {
        '': { name: 'app', version: '1.0.0' },
        'node_modules/l': { resolved: 'l', link: true },
        'node_modules/a/node_modules/b': { ...bumped, inBundle: true },
      },
      {},
      0,
    ],
  ];
  for (const [label, packages, manifests, expected] of registryCases) {
    const read = async (name, version) => {
      if (manifests === 'unreachable') throw new Error('the registry is unreachable');
      return manifests[`${name}@${version}`];
    };
    const found = await findRegistryMismatches(packages, { 'node_modules/a': good }, read);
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
async function main() {
  if (process.argv.includes('--self-test')) {
    await selfTest();
    console.log('lint:lockfile self-test: every rejected shape was caught');
    return;
  }
  let text = readFileSync(LOCKFILE, 'utf8');

  if (process.argv.includes('--fix') && !CONFLICT_MARKER.test(text)) {
    const lockfile = JSON.parse(text);
    const rewritten = rewriteToPublicRegistry(lockfile);
    if (rewritten > 0) {
      text = `${JSON.stringify(lockfile, undefined, 2)}\n`;
      writeFileSync(LOCKFILE, text);
    }
    console.log(`lint:lockfile --fix - rewrote ${rewritten} resolution(s) to ${ALLOWED_PREFIX}`);
  }

  const base = basePackages();
  let offenders = findLockfileProblems(text, base);
  let read = 0;
  if (offenders.length === 0 && process.argv.includes('--registry')) {
    const { packages } = JSON.parse(text);
    read = changedRegistryEntries(packages, base).length;
    offenders = await findRegistryMismatches(packages, base);
  }

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ offenders: offenders.length, entries: offenders }, undefined, 2));
  } else if (offenders.length > 0) {
    report(offenders);
  } else {
    const total = Object.keys(JSON.parse(text).packages ?? {}).length;
    const checked = process.argv.includes('--registry') ? `, ${read} changed and published` : '';
    console.log(
      `lint:lockfile - OK, all resolutions on ${ALLOWED_PREFIX} (${total} entries${checked}).`,
    );
  }

  process.exitCode = offenders.length > 0 ? 1 : 0;
}

await main();
