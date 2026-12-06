# Expo HAS CHANGED

Read the exact versioned docs at <https://docs.expo.dev/versions/v57.0.0/> before writing any code.

This app targets **Expo SDK 57**. `react` and `react-native` are pinned to the
exact versions the SDK chooses, and it moves those pins within its own patch
line: 57.0.17 moved `react-native` from 0.86.2 to 0.86.3. The Expo packages
themselves take SDK-compatible ranges, such as the tilde range on `expo`. Read
the current versions from `package.json` rather than from this file, change
them only through `npx expo install --fix`, and do not use older SDK docs or
examples.

Two things from that upgrade are easy to trip over:

- `expo/fetch` backs `globalThis.fetch` since SDK 56. Call `fetch` directly; do
  not import it.
- `npm` must resolve against `https://registry.npmjs.org/`, which the committed
  `.npmrc` pins. A corporate mirror that lags the public registry reports the
  newest published versions as unpublished and blocks `expo install --fix`.

Two overrides in `package.json` are deliberate security pins, not leftovers:
`minimatch@10` resolves to 11.0.9 because `@expo/fingerprint` and
`eslint-plugin-sonarjs` still ask for `^10.2.6`, and `katex` resolves to 0.19.1
because `micromark-extension-math` still asks for `^0.16.0` — both below the
fixed release. Delete an override only when every parent widens past it; then
re-run `npm audit`, `npm run lint` (sonarjs uses minimatch), and
`npm run lint:md` (markdownlint loads katex).

## Code quality gates

A strict, type-aware ESLint config (`eslint.config.mjs`) plus Prettier and Husky
hooks are enforced. Before committing, keep these green:

- `npm run lint` - strict ESLint, `--max-warnings=0`, **no** `eslint-disable`/`any`/non-null `!`.
- `npm run format:check` - Prettier.
- `npm run lint:md` - markdownlint; CI's build job runs this same script.
- `npm run typecheck` and `npm run test:coverage`.

Hooks run automatically: **pre-commit** (`lint-staged`), **commit-msg**
(commitlint / Conventional Commits), **pre-push** (`lint:actions`,
`lint:lockfile`, `lint`, `lint:md`, `format:check`, `typecheck`,
`test:coverage`).
Requires **Node.js 22+**. Every exported symbol needs a JSDoc block.

`lint-staged` has no glob for `.maestro/**`, so the pre-commit hook will not
format those files; `format:check` in the pre-push hook is what catches them.

### Tests and motion

Tests must not depend on animation timing. `jest.setup.ts` forces
`useReducedMotion` and `useReducedMotionState` to the reduced answer for every
suite; a test that needs the real hook opts out with `jest.unmock` and mocks
`AccessibilityInfo` itself. One-shot animations (`Entrance`, `useMountPop`,
`Sheet`) wait for `known: true`, so a mock must return both `reduced` and
`known`. A test that mounts an animated primitive should assert the resulting
state, not wait for the animation.

The suite default is 5 s. Only files with a measured cold cost override it:
`OtpPrompt.sheet`, `Sheet` and `useMountPop` 30 s; `ConnectScreen` and
`Entrance` 15 s. Measure with `npx jest --clearCache` followed by
`npm run test:coverage`, and put the numbers and the reason next to the
override. Prefer making the test deterministic over raising the budget.

## Dependency updates

- One independently landable concern per Dependabot group. A rule-changing
  package must not share a group with packages that can land alone.
- `typescript-eslint` and `@typescript-eslint/*` are isolated and held at
  `~8.72.2`: the 8.73/8.74 releases overflow the stack in
  `no-unsafe-class-instance-assignment` on the `Animated.View` style arrays in
  `Button.tsx` and `Entrance.tsx`. The scoped packages are transitive and move
  with their parents; the root `typescript-eslint` pin controls the lint stack.
  The hold is minor+major; a patch on the current line still arrives.
  Owner: the maintainer. Lift when a stable release fixes the rule: remove the
  ignore and the pin, run `npm run lint`, then upgrade or re-hold.
- A new hold names its blocker, its scope, its owner and its lift condition.
- Prefer `@dependabot rebase` to keep auto-merge on. The "Update branch" button
  merges `main` and normally switches auto-merge off, so use it only when a
  human will merge. Never push a human commit: `dependabot-gate` rejects it.

## EAS CLI pin

Every `expo/expo-github-action` step pins `eas-version: 27.11.0`,
`eas-cache: false`, and `packager: npm`. The release workflows are split so no
job mixes the EAS CLI with signing secrets or `contents: write`: `prepare` and
`verify-update` run EAS read-only, `build` and `publish` run no EAS.
`check:release` fails on `latest`, a range, an enabled cache, a missing packager, or
an `eas` command in a job that holds release write authority, the signing
environment, or signing secrets. The EAS env is sanitized in prepare and
re-sanitized in build; the signer loads only `eas-production.resanitized.env`.

`eas-cli` is not a dependency, so Dependabot does not manage this pin and a
change to it must not be auto-merged. The exact version has no committed
lockfile; its transitive tree resolves at install time. Owner: the maintainer.
Lift: evaluate a new release, bump every workflow, run `npm run check:release`,
and land the change as one reviewed commit.

## CI ownership

Every job runs in GitHub Actions. Each job has exactly one owner — do not add a
second workflow that produces the same artifact, because two systems firing on
one release tag means a double build and two updates racing to the same channel.

EAS Workflows (`.eas/workflows/`) was tried and removed. Publishing an update
only uploads a JavaScript bundle, so it needs no EAS compute, and on the free
plan every EAS job waits for a worker — an observed update job sat over an hour
before starting. The same publish from a GitHub-hosted runner takes about two
minutes and costs nothing: standard runners are free for public repositories.
Do not move a job back to EAS Workflows without a paid plan and a reason that
survives that comparison.

What still runs on EAS infrastructure is the part that genuinely needs it:
`eas build` compiles on EAS builders, so `release-apk.yml` and
`development-build.yml` queue there and are subject to that queue. Everything
else — `release-ota.yml`, `preview-update.yml`, `branch-cleanup.yml` — only
talks to the EAS API from the runner.

`release-apk-sms.yml` owns the SMS auto-read APK, and is the only release job
that compiles on a GitHub runner rather than on EAS. It runs Gradle through
`scripts/build-sms-apk.mjs` after `release-apk.yml` and `release-ota.yml`, takes
its version, signer and signing-scheme profile from the standard APK they
attached, and checks its runtime against the update on `production-sms`, the
channel only it follows.

`release-ota.yml` publishes each release to both channels, one matrix leg each.
Its signing key lives in the `release-signing` Environment, limited to `main`.
`sms-apk-check.yml` builds the same APK with a throwaway key on pull requests,
with no secrets, and runs the native module's JVM tests. `npm run check:release`
in CI keeps the asset names, channels and tag provenance of these workflows in
step with the app. Every release workflow first calls `verify-release-tag.yml`
and checks out the commit it returns.

A release job builds that verified tag but runs its security helpers from the
workflow revision (`github.sha`) staged under `.release-tools`. A tag cut before
a verifier, sanitizer or guard existed therefore still publishes, while a tag
cannot substitute its own helper. `check:release` pins the staging checkout, the
install step and the helper list.

Every workflow that touches EAS starts with the same `EXPO_TOKEN` guard step, so
a fork without an Expo account gets a green skip instead of a red run. Keep that
shape when adding one.

`expo-sdk-refresh.yml` owns the Expo SDK 57 patch line. It runs weekly. The
`refresh` job is read-only and sets `npm_config_ignore_scripts=true` for the
whole job, so `npm ci --ignore-scripts` and `expo install --fix` both skip
dependency install scripts. It proves the
result with every CI gate that needs no secret (including Expo Doctor and the
importer contract), runs `scripts/check-refresh-diff.mjs` (only existing
dependency versions may move), and uploads a two-file patch. A read-only
`verify` job copies the base commit's two checkers into a fresh temporary
folder outside the downloaded patch, applies the patch, runs those copies, and
records the patch's checksum.
A `push` job with write access and no Node/npm applies the patch only when its
checksum matches, asserts exactly `package.json` and `package-lock.json` are
regular 100644 text files, turns git hooks off in each step before any git
command that can run one, and pushes a run-scoped branch. It
then calls `sms-apk-check.yml` for the APK build and JVM tests before opening
the pull request with `GITHUB_TOKEN`, so that pull request normally starts no
workflows: the gates run inside the workflow. If GitHub offers "Approve
workflows to run", approve it and wait for the required checks before merging.
`npm run check:release` pins the verify and apply scripts line for line, run in
bash at the checkout root, and requires any push step that applies or reads
the patch to be that apply script. It fails when a job here that holds write
access or a secret names Node or a package manager, calls a workflow, or uses
an action other than checkout of the base commit without stored credentials or
download of this run's artifact into the runner's temp folder.
The GitHub App token (or a maintainer close/reopen) that would make normal
`pull_request` CI run remains owner-gated. The accepted residual is that a
normal `pull_request` run executes refreshed dependency install scripts with
`SONAR_TOKEN` available, as any dependency PR does.
Do not hand this line back to Dependabot — an expo patch can move a native pin,
and Dependabot resolves to npm `latest` instead of the SDK's
`bundledNativeModules`.

Releases are distributed as the two APKs attached to the GitHub Release. Nothing
here builds or submits a store binary, and nothing should be added that does
without agreeing the distribution channel first.

The EAS project id is committed in `app.json`. It is not a secret — the app
sends it to `u.expo.dev` on every launch — and `owner` already pins the repo to
one Expo account, so nothing is gained by resolving it at build time. A fork
changes both fields together.

`updates.url` is deliberately not committed: each workflow derives it from that
id with `eas update:configure`, so the endpoint cannot drift away from the
project it points at.

That command also gives each `eas.json` build profile that has no channel its
own name as the channel. The runtime fingerprint hashes `eas.json` byte for
byte, so the SMS signing job, which cannot run the CLI, repeats that edit with
`scripts/apply-updates-url.mjs --eas-json`, and its `prepare` job fails if the
CLI wrote anything else. Re-check that step when bumping `eas-version`.

## E2E has flows but no runner

`.maestro/` holds two flows and `eas.json` has an `e2e-test` build profile, but
nothing runs them automatically: hosted Maestro runs are an EAS paid-plan
feature. Run them by hand against a device or emulator until the account is
upgraded.
