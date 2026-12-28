#!/usr/bin/env node

/**
 * Validation shared by the local hook and main CI. The fast local profile
 * keeps lint, secret scanning, scripts type checking and procedure
 * parity. Main verify runs workspace type checks.
 *
 * WHY THESE GATES. Each one is here because of a regression that reached main
 * and was first seen after the push — the comment on each gate names its
 * regression. Three set the pattern: a `vitest` import where
 * the repo requires `vite-plus/test` (the suite passes, only the lint rejects
 * it — `lint:repo`); a `TediEnv`
 * missing a property (vitest does not type-check, so
 * only `tsc` sees it); an actionlint SC2016 that a machine without shellcheck
 * reports as clean. Profiles choose where these checks run.
 *
 * THREE DELIBERATE PROPERTIES.
 *
 * 1. Scoped by changed path, because an unscoped gate is a slow gate and a slow
 *    gate gets bypassed. Only the gates whose inputs changed run. The slow
 *    whole-repo scans (knip dead code) are not here at all: `bun run lint:deep`
 *    is the explicit lane for those, before a large refactor.
 *
 * 2. A gate whose TOOL is missing warns and does not block; a gate that RUNS
 *    and fails does block. Missing shellcheck must not make the repo
 *    unpushable, but it must also never read as "clean" — that exact silence is
 *    what let the SC2016 reach main.
 *
 * 3. Concise progress, specific failures. Pipes receive phase start/finish
 *    lines so a running gate cannot look like a hung push. A
 *    failure prints the gate's name, the first lines of its output, the path of
 *    the full log, and the one command that fixes it when the gate knows it.
 *    Nobody has to read a screenful of nested type paths to learn which gate
 *    failed, and nobody is asked to guess which regenerate command a stale
 *    artifact wants.
 *
 * 4. A failure says whose it is. A gate that was killed, or whose only failures
 *    are test-runner timeouts, failed on the machine; a gate that also fails on
 *    the push base failed on main. Both still block, both are named as such,
 *    and the last line (`pre-push-verdict:`) tells `bun run push` which it was,
 *    so only a failure of the change spends that change's retry budget. See
 *    scripts/dev/push-gate-failure.ts and preflight-baseline.mjs.
 *
 * Usage: preflight-gates.mjs [--remote-url <url>] [--base <sha> --head <sha>] [--all] [--files <path>...]
 *
 * `--private-rules-applied-by-tedi-runtime` is for tedi-runtime's repo_commit
 * exact-tree check only, together with `--files`. That check runs in a shared
 * workstation container, so tedi-runtime applies the private customer rules
 * itself and refuses the commit there (apps/tedi-runtime/src/
 * repo-commit-private-scan.ts); the scan below then runs the generic rules.
 */

import { spawnSync } from "node:child_process";
import {
	GATE_TIMEOUT_MS,
	pushLoadBudget,
	runBoundedAsync,
	TIMED_OUT,
} from "../dev/push-timeout.ts";
import {
	gateInProfile,
	migrationOrderGate,
	procedureParityGates,
} from "./preflight-profiles.mjs";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	affectedWorkspaces,
	relatedTestTargetsByWorkspace,
	testRunnerFor,
} from "./preflight-test-targets.mjs";
import {
	fsBunSelectionIo,
	selectBunTestFiles,
	selectBunTestWorkspaces,
} from "./preflight-bun-test-selection.mjs";
import { typeCheckTargets } from "./preflight-typecheck-targets.mjs";
import {
	fsRepoReader,
	isD1SchemaGateInput,
	schemaRuntimeImports,
} from "./preflight-db-targets.mjs";
import {
	contentionAdvice,
	describeLoadPressure,
	readLoadPressure,
} from "../lib/machine-load.ts";
import { detachedGitEnv } from "../oss/git-env.ts";
import {
	defaultPushBase,
	parsePushRanges,
	pushesToCanonicalRepo,
	selectPushRangeFiles,
} from "./push-range-selection.mjs";
import { GATES as REPO_LINTS } from "../lint-repo.ts";
import { workerConfigShapeWarning } from "./worker-config-shape.mjs";
import { baseCheckout, markBaseFailures } from "./preflight-baseline.mjs";
import { gateReportedTimeout } from "../dev/push-gate-detectors.ts";
import {
	formatVerdict,
	gateFailureKind,
	overallVerdict,
} from "../dev/push-gate-failure.ts";
import {
	missingWorkItemTrailers,
	workItemTrailerError,
} from "./work-item-trailers.mjs";

/** Network availability never overrides the offline per-config trailer decision. */
function checkOpsOverlay(repoRoot, ranges) {
	const warnings = [],
		errors = [],
		checked = new Set();
	const git = (args) => {
		const result = spawnSync("git", args, {
			cwd: repoRoot,
			encoding: "utf8",
			env: detachedGitEnv(),
		});
		if (result.status !== 0)
			throw new Error("Cannot read Ops-Overlay push range");
		return result.stdout;
	};
	for (const { base, head } of ranges) {
		const from = /^0+$/.test(base) ? defaultPushBase(repoRoot) : base;
		const configs = git([
			"diff",
			"--name-only",
			from ?? "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
			head,
		])
			.trim()
			.split("\n")
			.filter((path) =>
				/^(apps|packages)\/.+\/(wrangler\.jsonc|cloudflare\.config\.ts)$/.test(
					path,
				),
			);
		for (const path of configs) {
			const commits = git([
				"log",
				"--format=%H",
				from ? `${from}..${head}` : head,
				"--",
				path,
			])
				.trim()
				.split("\n")
				.filter(Boolean);
			for (const commit of commits) {
				const messages = git(["show", "-s", "--format=%B", commit]);
				const trailers = [
					...messages.matchAll(/^Ops-Overlay: ([a-f0-9]{40}) (\S+)\s*$/gm),
				].filter((match) => match[2] === path);
				if (!trailers.length) {
					errors.push(`${path}: missing Ops-Overlay: <full ops SHA> ${path}`);
					continue;
				}
				for (const [, sha] of trailers) {
					if (checked.has(sha)) continue;
					checked.add(sha);
					const result = spawnSync(
						"gh",
						[
							"api",
							`repos/tedix-hq/tedix-cloud-ops/commits/${sha}`,
							"--jq",
							".sha",
						],
						{
							cwd: repoRoot,
							encoding: "utf8",
							timeout: 5000,
							stdio: ["ignore", "pipe", "pipe"],
						},
					);
					if (result.status !== 0)
						warnings.push(
							`Ops-Overlay ${sha}: GitHub unavailable; keeping offline trailer check`,
						);
					else if (result.stdout.trim() !== sha)
						errors.push(
							`Ops-Overlay ${sha}: GitHub returned a different commit`,
						);
				}
			}
		}
	}
	return { errors, warnings };
}

const repoRoot = spawnSync("git", ["rev-parse", "--show-toplevel"], {
	cwd: process.cwd(),
	encoding: "utf8",
	env: detachedGitEnv(),
}).stdout?.trim();

const args = new Set(process.argv.slice(2));
const runAll = args.has("--all");
const profile = args.has("--local-fast")
	? "local-fast"
	: args.has("--ci-policy")
		? "ci-policy"
		: "full";
// Train ranges only broaden the real push range supplied by Git's hook.
const trainRangeArgs = JSON.parse(process.env.TEDIX_PUSH_TRAIN_RANGES || "[]");
if (
	!Array.isArray(trainRangeArgs) ||
	trainRangeArgs.some((arg) => typeof arg !== "string")
) {
	throw new Error("invalid push train ranges");
}
const trainCandidate = trainRangeArgs.length > 0;
const queuedPush = Boolean(process.env.TEDIX_PUSH_DEADLINE_MS);
const pushRanges = [
	...parsePushRanges(process.argv.slice(2)),
	...parsePushRanges(trainRangeArgs),
];
if (args.has("--ops-overlay-only")) {
	if (!pushRanges.length)
		throw new Error("--ops-overlay-only requires --base and --head");
	const result = checkOpsOverlay(repoRoot, pushRanges);
	for (const warning of result.warnings) console.error(`Warning: ${warning}`);
	for (const error of result.errors) console.error(error);
	console.log(`Ops-Overlay: ${result.errors.length ? "failed" : "passed"}`);
	process.exit(result.errors.length ? 1 : 0);
}
// The pre-push hook passes the push target's URL; `bun run verify` has none.
const remoteUrlIndex = process.argv.indexOf("--remote-url");
const remoteUrl =
	remoteUrlIndex === -1 ? undefined : process.argv[remoteUrlIndex + 1];
// An explicit file list, for a caller that holds the change set but has not
// written a commit yet — the tedi push gate reads the paths it is about to
// publish straight off the workstation checkout.
const filesIndex = process.argv.indexOf("--files");
const fileArguments =
	filesIndex === -1
		? undefined
		: process.argv.slice(filesIndex + 1).filter((a) => !a.startsWith("--"));

const privateRulesAppliedByTediRuntime = process.argv.includes(
	"--private-rules-applied-by-tedi-runtime",
);
if (privateRulesAppliedByTediRuntime && !fileArguments?.length)
	throw new Error(
		"--private-rules-applied-by-tedi-runtime is only for the tedi exact-tree check with --files",
	);

function changedFiles() {
	if (runAll) return null;
	if (fileArguments?.length) return fileArguments;
	if (pushRanges.length) return selectPushRangeFiles(repoRoot, pushRanges);
	// No base (no upstream, no origin/main) means a full scan.
	const base = defaultPushBase(repoRoot);
	if (!base) return null;
	return selectPushRangeFiles(repoRoot, [{ base, head: "HEAD" }]);
}

const files = changedFiles();
const touched = (predicate) => files === null || files.some(predicate);
const has = (bin) =>
	spawnSync("command", ["-v", bin], { shell: true }).status === 0;

/**
 * The D1 gate shells out to `node ../../node_modules/jiti/lib/jiti-cli.mjs`,
 * because the schema checker needs `node:sqlite` and Bun has no such module.
 *
 * With no real node on PATH that command does NOT fail cleanly. `bun run`
 * injects its own `node` shim into a package script's PATH, so jiti executes
 * under Bun, transpiles the checker into a base64 `data:` URL, and Bun rejects
 * it with `NameTooLong while resolving package 'data:text/javascript;base64,…'`
 * followed by a screenful of encoded source. Nothing in that names the cause,
 * and it has cost repeated investigations.
 *
 * `spawnSync` does NOT see the shim (it resolves against the real PATH), so an
 * ENOENT here is an honest answer to "is there a node".
 */
function hasRealNode() {
	const probe = spawnSync("node", ["--version"], { encoding: "utf8" });
	return probe.error === undefined && probe.status === 0;
}

const NODE_REQUIRED_HINT =
	"refusing to run: no `node` on PATH.\n" +
	"This gate runs the schema checker through jiti under Node, because it\n" +
	"needs `node:sqlite`, which Bun does not provide. Without a real node,\n" +
	"`bun run` substitutes its own shim and the failure surfaces as an\n" +
	"unreadable `NameTooLong` data-URL error instead of this message.\n" +
	"Install Node, or put an existing one on PATH for this command:\n" +
	"  PATH=/path/to/node/bin:$PATH git push";

const workflowsTouched = touched((f) => f.startsWith(".github/"));
const dependencyInputsTouched = touched(
	(f) =>
		/(^|\/)(package\.json|bun\.lockb?|bunfig\.toml|\.gitignore)$/.test(f) ||
		f === "scripts/ci/check-deps.mjs" ||
		f === "scripts/ci/preflight-gates.mjs",
);
let schemaImports;
const dbTouched = touched((f) =>
	isD1SchemaGateInput(f, () => {
		schemaImports ??= schemaRuntimeImports(fsRepoReader(repoRoot));
		return schemaImports;
	}),
);
const scriptsTouched = touched((f) => f.startsWith("scripts/"));

// Starter templates install from their own lockfiles. Their production builds
// belong to changes in those templates, not every run of the script test suite.
const cmsTedixTemplateTouched = touched((f) =>
	f.startsWith("apps/cms/templates/tedix/"),
);
const cmsMarketingTemplateTouched = touched((f) =>
	f.startsWith("apps/cms/templates/marketing/"),
);

// Build the public widget when its source or dependencies change.
const widgetBundleTouched = touched(
	(f) =>
		f === "bun.lock" ||
		f.startsWith("apps/widget/src/") ||
		f.startsWith("packages/chat-transport/src/") ||
		f.startsWith("packages/webmcp-core/src/") ||
		f.startsWith("packages/mcp-shared/src/") ||
		f.startsWith("packages/design-tokens/src/"),
);

// The Doc, Sheet and Slides clients are committed bundles of OS gadget code and
// shared packages. A change to code they share has to regenerate each client
// that bundles it; CI's push gate reads them only after the commit is on main.
const officeEditorInputsTouched = touched(
	(f) =>
		f === "bun.lock" ||
		f.startsWith("apps/os/") ||
		/^packages\/[^/]+\/src\//.test(f),
);

// cms-runtime bundles Emdash outside Astro and stubs its Astro-only imports, so
// an Emdash update can add an import that only its production build reports.
const cmsRuntimeBundleTouched = touched(
	(f) =>
		f === "bun.lock" ||
		f.startsWith("patches/") ||
		f.startsWith("apps/cms-runtime/"),
);

/**
 * `worker-configuration.d.ts` is generated from `wrangler.jsonc` by the
 * installed wrangler, so those two plus the generator and the lockfile (a
 * wrangler bump changes the output) are its whole input set. Used to run
 * unscoped inside `lint:repo` — a `wrangler types` spawn per app on every push.
 */
const workerTypesTouched = touched(
	(f) =>
		f === "bun.lock" ||
		f.endsWith("/wrangler.jsonc") ||
		f.endsWith("/worker-configuration.d.ts") ||
		f === "scripts/generate-worker-types.ts" ||
		f === "scripts/worker-types-workspaces.ts",
);
/**
 * The tracked `wrangler.oss-example*.json` files are rendered from each
 * Worker's `wrangler.jsonc` and the sanitized installation manifest. Selecting
 * tests by import graph misses a `wrangler.jsonc` edit, so the drift otherwise
 * surfaces only in the nightly installation-manifest suite.
 */
const ossExampleInputsTouched = touched(
	(f) =>
		/^apps\/[^/]+\/wrangler\.(jsonc|oss-example(\.secrets)?\.json)$/.test(f) ||
		f.startsWith("packages/installation-manifest/"),
);
// Deferred until the workspace graph below is built: type-checking only the
// workspace that OWNS a changed file has the same blind spot the test gate had.
// A consumer-only break — renaming an export nothing inside the package uses —
// type-checks clean in the package and fails in every consumer.
let typeCheckedWorkspaces = [];

/**
 * The tests covering the changed files. Each workspace's own vitest config is
 * what gives a Workers app its workerd pool and a package its aliases; a single
 * root `vitest related` run cannot load those projects (`cloudflare:workers`
 * and `bun:test` imports fail). Tests under scripts/ are bun:test programs and
 * run through bun. Deleted paths are excluded: a removed file has no dependents
 * left to find.
 *
 * Which workspaces get asked — the owner AND the workspaces that depend on a
 * changed package — lives in preflight-test-targets.mjs with its own test.
 */
const relatedTestTargets = (files ?? []).filter(
	(f) =>
		/^(apps|packages|scripts)\//.test(f) &&
		/\.(ts|tsx|js|mjs)$/.test(f) &&
		existsSync(`${repoRoot}/${f}`),
);
const manifestCache = new Map();
const readWorkspaceManifest = (workspaceDir) => {
	if (manifestCache.has(workspaceDir)) return manifestCache.get(workspaceDir);
	let manifest = null;
	try {
		const raw = JSON.parse(
			readFileSync(`${repoRoot}/${workspaceDir}/package.json`, "utf8"),
		);
		const deps = new Set();
		for (const field of [
			"dependencies",
			"devDependencies",
			"peerDependencies",
		]) {
			for (const name of Object.keys(raw[field] ?? {})) deps.add(name);
		}
		manifest = {
			name: raw.name,
			deps,
			testScript: raw.scripts?.["test:run"] ?? raw.scripts?.test ?? "",
			// A bun workspace whose runner takes test files as arguments; the
			// gate then passes the files whose import graph reaches the change.
			relatedScript: raw.scripts?.["test:related"] ?? "",
		};
	} catch {
		// A workspace without a readable package.json simply never matches.
		manifest = null;
	}
	manifestCache.set(workspaceDir, manifest);
	return manifest;
};
/** Which lane a workspace's tests run in. See preflight-test-targets.mjs. */
const workspaceTestRunner = (workspaceDir) =>
	testRunnerFor(
		readWorkspaceManifest(workspaceDir),
		existsSync(`${repoRoot}/${workspaceDir}/vitest.config.ts`) ||
			existsSync(`${repoRoot}/${workspaceDir}/vite.config.ts`),
	);
const isTestableWorkspace = (workspaceDir) =>
	workspaceTestRunner(workspaceDir) !== null;
const workspaceDirs = ["apps", "packages"].flatMap((root) => {
	try {
		return readdirSync(`${repoRoot}/${root}`, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => `${root}/${entry.name}`);
	} catch {
		return [];
	}
});
const relatedByWorkspace = relatedTestTargetsByWorkspace(relatedTestTargets, {
	isTestableWorkspace,
	readManifest: readWorkspaceManifest,
	workspaceDirs,
});
typeCheckedWorkspaces = [
	...new Set([
		...typeCheckTargets(files, (workspaceDir) =>
			existsSync(`${repoRoot}/${workspaceDir}`),
		),
		...(profile === "local-fast" || profile === "ci-policy"
			? []
			: affectedWorkspaces(files, {
					isRelevantWorkspace: (workspaceDir) =>
						existsSync(`${repoRoot}/${workspaceDir}/package.json`),
					readManifest: readWorkspaceManifest,
					workspaceDirs,
				})),
	]),
].sort();
const changedScriptTests = relatedTestTargets.filter((f) =>
	/^scripts\/.*\.test\.(ts|mjs|js)$/.test(f),
);

// A migration file is not a test target, so `vitest related` maps it to nothing
// on its own; any change under the migration directory runs the packages/db
// migration suite.
const migrationsTouched = (files ?? []).some((f) =>
	/^packages\/db\/drizzle\//.test(f),
);
// A dependency, patch or workspace-license change can bring in a license the
// product cannot ship, or a patch with no third-party notice.
const licenseInputsTouched = touched(
	(f) =>
		/(^|\/)(patches\/|package\.json$)/.test(f) ||
		f === "bun.lock" ||
		f === "THIRD_PARTY_NOTICES.md" ||
		f.startsWith("scripts/oss/"),
);

const TYPE_ERROR_FIX =
	"adapt the code to the type error — after a dependency bump, to the new API";
const TEST_FIX =
	"fix the failing test, or the code it covers — never delete the assertion to go green";

/**
 * The test gate for a bun-runner workspace. bun:test has no `related` query,
 * so a workspace that only exposes `test:run` runs its whole suite — the
 * smallest honest unit. A workspace exposing `test:related` takes test files
 * as arguments, and gets the files whose import graph reaches the changed
 * files (preflight-bun-test-selection.mjs), or the whole suite when the
 * selection names a reason it cannot be trusted. Either way the command is the
 * workspace's own script, never one reconstructed here.
 */
const bunSelectionIo = fsBunSelectionIo(repoRoot, workspaceDirs);
function bunSuiteGate(workspace) {
	const whole = (suffix = "") => ({
		name: `tests (${workspace}${suffix})`,
		when: true,
		cwd: repoRoot,
		cmd: ["bun", "run", "--cwd", workspace, "test:run"],
		fix: TEST_FIX,
	});
	if (!readWorkspaceManifest(workspace)?.relatedScript) return whole();
	const selection = selectBunTestFiles({
		workspaceDir: workspace,
		changedFiles: files ?? [],
		io: bunSelectionIo,
	});
	if (selection.mode === "all")
		return whole(`, whole suite: ${selection.reason}`);
	return {
		name: `tests reaching the changed files (${workspace}, ${selection.files.length} of ${selection.total} files)`,
		when: selection.files.length > 0,
		cwd: repoRoot,
		cmd: ["bun", "run", "--cwd", workspace, "test:related", ...selection.files],
		fix: TEST_FIX,
	};
}

/**
 * `fix` is the ONE command that resolves the gate when the gate knows it (a
 * string, or a function of the gate's output when the output decides); a gate
 * whose failure needs a diagnosis has none, and its own output is the
 * diagnosis.
 */
const gates = [
	{
		/*
		 * FIRST, and unconditional. Every later gate runs a tool from
		 * node_modules (Oxlint, Sherif, tsc, the scanners); one that has drifted
		 * from the lockfile reports findings the pinned version would not. The
		 * lockfile gate proves bun.lock agrees with the manifests but cannot see
		 * node_modules; this closes that gap and repairs the drift. ~300ms when
		 * already satisfied.
		 */
		name: "node_modules matches the lockfile",
		when: true,
		cmd: ["bun", "install", "--frozen-lockfile"],
		fix: "bun install   (then commit the regenerated bun.lock)",
		// Nothing below is trustworthy until this passes, so the run stops here.
		fatal: true,
	},
	{
		name: "lint:code (Oxlint errors)",
		when: true,
		cmd: ["bun", "run", "lint:code"],
	},
	{
		name: "lint:repo (architecture boundaries)",
		when: true,
		cmd: ["bun", "run", "lint:repo"],
	},
	{
		// Sherif catches a package declared at two versions across members;
		// check-deps.mjs adds catalog escapes and a manifest edited without
		// regenerating bun.lock, which breaks `bun install --frozen-lockfile` on
		// a clean checkout of main.
		name: "lint:deps (Sherif + catalog escape + lockfile drift)",
		when: dependencyInputsTouched,
		cmd: ["bun", "run", "lint:deps"],
		fix: 'use "catalog:" for catalog-declared deps; after a manifest edit run bun install and commit bun.lock',
	},
	{
		// Deliberately the host's own actionlint rather than downloading the
		// pinned release: a hook that fetches and executes a binary is a worse
		// trade than asking for `brew install actionlint`.
		name: "actionlint",
		when: workflowsTouched,
		cmd: ["actionlint", "-color=false"],
		requires: "actionlint",
		requiresHint: "brew install actionlint",
	},
	{
		name: "workflow timeouts and pull_request_target safety",
		when: workflowsTouched,
		cmd: ["node", "scripts/oss/workflow-sanity.mjs"],
		fix: "give the job a timeout-minutes; never check out pull request head code under pull_request_target",
	},
	{
		name: "generated Worker types are current",
		when: workerTypesTouched,
		cmd: ["bun", "run", "types:check"],
		fix: "bun run types:generate",
	},
	{
		name: "generated Wrangler OSS examples are current",
		when: ossExampleInputsTouched,
		cmd: ["bun", "run", "installation-manifest:overlay:check"],
		fix: "bun run installation-manifest:overlay",
	},
	{
		name: "D1 schema, history, chain, destructive-DDL",
		when: dbTouched,
		cmd: ["bun", "run", "--cwd", "packages/db", "db:migrate:check"],
		// Diagnose the environment BEFORE the gate can fail incomprehensibly.
		precondition: () => (hasRealNode() ? null : NODE_REQUIRED_HINT),
	},
	{
		name: "widget build",
		when: widgetBundleTouched,
		cmd: ["bun", "run", "--cwd", "apps/widget", "build"],
	},
	{
		name: "cms-runtime build",
		when: cmsRuntimeBundleTouched,
		cmd: ["bun", "run", "--cwd", "apps/cms-runtime", "build"],
		fix: "alias the new Astro-only import in apps/cms-runtime/vite.config.ts to src/emdash-virtual-stubs.ts, or stop importing the Emdash entry that pulls it in",
	},
	...["doc", "sheet", "slides"].map((editor) => ({
		name: `office editor client matches its sources (${editor})`,
		when: officeEditorInputsTouched,
		cmd: ["bun", "run", "--cwd", "apps/os", `${editor}:check`],
		fix: `bun run --cwd apps/os ${editor}:generate, then commit the generated client, office-editor-versions.ts and office-editor-client-shas.json`,
	})),
	{
		// `scripts/` is not a workspace, so the per-workspace sweep below never
		// sees it. Scoped to the tree it covers.
		name: "type-check scripts/",
		when: scriptsTouched,
		cmd: ["bun", "run", "type-check:scripts"],
		fix: TYPE_ERROR_FIX,
	},
	...typeCheckedWorkspaces.map((workspaceDir) => ({
		name: `type-check ${workspaceDir}`,
		when: true,
		cmd: ["bun", "run", "--cwd", workspaceDir, "type-check"],
		optional: true, // not every workspace defines one
		// apps/cms type-checks behind its template snapshot; a stale snapshot is
		// a regenerate, not a type error.
		fix: (output) =>
			/snapshot:template/.test(output)
				? `bun run --cwd ${workspaceDir} snapshot:template`
				: TYPE_ERROR_FIX,
	})),
	{
		name: "type-check:workers apps/tedi-runtime",
		when: runAll || typeCheckedWorkspaces.includes("apps/tedi-runtime"),
		cmd: ["bun", "run", "--cwd", "apps/tedi-runtime", "type-check:workers"],
		fix: TYPE_ERROR_FIX,
	},
	...procedureParityGates(files).map((gate) => ({
		...gate,
		precondition: () => (hasRealNode() ? null : NODE_REQUIRED_HINT),
	})),
	...selectBunTestWorkspaces(
		files ?? [],
		relatedByWorkspace.keys(),
		workspaceDirs.filter(
			(workspace) => workspaceTestRunner(workspace) === "bun",
		),
	).map((workspace) => bunSuiteGate(workspace)),
	...[...relatedByWorkspace.entries()]
		.filter(([workspace]) => workspaceTestRunner(workspace) === "vitest")
		.map(([workspace, targets]) => ({
			name: `tests related to the changed files (${workspace})`,
			when: true,
			cwd: `${repoRoot}/${workspace}`,
			cmd: [
				`${repoRoot}/node_modules/.bin/vp`,
				"test",
				"related",
				...targets,
				"--run",
			],
			// vp shells out to node; without a real one it dies as `env: node: No
			// such file or directory`, which reads as a broken repo rather than a
			// broken PATH.
			precondition: () => (hasRealNode() ? null : NODE_REQUIRED_HINT),
			fix: "fix the failing test, or the code it covers — never delete the assertion to go green",
		})),
	{
		// Scans the pushed range's published files and commit identities.
		name: "OSS secret and customer-identity scan",
		when: true,
		cmd: [
			"bun",
			"scripts/oss/secret-scan.ts",
			"--public",
			// A push to the canonical repository fails closed without the
			// private overlay: customer names and live ids pass the generic
			// rules unseen. A fork keeps the generic scan.
			...(pushesToCanonicalRepo(remoteUrl) && !privateRulesAppliedByTediRuntime
				? ["--require-private-rules"]
				: []),
			// Commit messages and identities in the pushed range publish too.
			...pushRanges.flatMap(({ base, head }) => [
				"--base",
				base,
				"--head",
				head,
			]),
			...(files === null ? [] : ["--paths", ...files]),
		],
		fix: "remove the value from the published file — never relax the pattern; a reviewed synthetic fixture earns a hash-bound entry in scripts/oss/secret-scan-allowlist.json; a commit finding is fixed by rewording or re-signing that unpushed commit",
	},
	{
		name: "changed script tests",
		when: changedScriptTests.length > 0,
		cmd: ["bun", "test", ...changedScriptTests],
		fix: "fix the failing test, or the code it covers — never delete the assertion to go green",
	},
	{
		name: "license map, dependency licenses and patch notices",
		when: licenseInputsTouched,
		cmd: ["bun", "run", "oss:check"],
		fix: "name the patch in THIRD_PARTY_NOTICES.md, or replace the dependency whose license is not on the allow-list in scripts/oss/dependency-licenses.ts",
	},
	{
		name: "migration gates for a changed migration",
		when: migrationsTouched,
		cmd: [
			"bun",
			"run",
			"--cwd",
			"packages/db",
			"test:run",
			"scripts/check-migrations.test.ts",
			"scripts/check-migrations-cascade.test.ts",
			"scripts/migration-integrity.test.ts",
		],
		fix: "fix the migration the gate names — a destructive rebuild needs a reviewed directive; applied migrations are never edited",
	},
	{
		name: "core-copy schema bundle matches its sources",
		when: (files ?? []).some((file) =>
			/^(packages\/db\/(drizzle-pg\/|src\/schema(?:-pg)?\/)|apps\/core-copy\/(scripts\/generate-migrations\.ts$|src\/(?:schema-(?:reviewed-migrations|rollout)\.ts|migrations\.generated\.ts)$)|apps\/api\/src\/core-schema-migrations\.generated\.ts$)/.test(
				file,
			),
		),
		cmd: [
			"bun",
			"test",
			"apps/core-copy/src/copy.test.ts",
			"-t",
			"generated migrations match the source schemas",
		],
		fix: "run generate:migrations in apps/core-copy and commit the generated changes",
	},
	migrationOrderGate(files, pushRanges),
	{
		name: "CMS Tedix starter template build",
		when: cmsTedixTemplateTouched,
		cmd: ["bun", "run", "cms:template:tedix:build"],
	},
	{
		name: "CMS marketing starter template build",
		when: cmsMarketingTemplateTouched,
		cmd: ["bun", "run", "cms:template:marketing:build"],
	},
];

const SHOWN_LINES = 12;
const isTerminal = Boolean(process.stderr.isTTY);
const active = gates.filter(
	(gate) => gate.when && gateInProfile(gate.name, profile),
);
const startedAll = Date.now();
const failures = [];
const warnings = [];
let ran = 0;
let logDir;

const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const formatDuration = (ms) => {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	return `${Math.floor(seconds / 60)}m${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
};
// A transient status line while a gate runs, only on a terminal, replaced by
// the next one and cleared before the summary. Pipes need a durable start
// line BEFORE the gate runs: otherwise a slow install looks like a hung push.
const progress = (text) => {
	if (isTerminal) process.stderr.write(`\r\x1b[K${text}`);
	else if (text) writeSync(2, `${text}: started\n`);
};
const finishProgress = (name, outcome, started) => {
	const ms = started === undefined ? 0 : Date.now() - started;
	if (!isTerminal)
		writeSync(
			2,
			`pre-push: ${name}: ${outcome}${started === undefined ? "" : ` in ${formatDuration(ms)}`}\n`,
		);
	if (trainCandidate || queuedPush)
		writeSync(2, `pre-push-timing: ${JSON.stringify({ name, outcome, ms })}\n`);
};

// actionlint runs shellcheck over every `run:` block ONLY when shellcheck is on
// PATH, and says nothing when it is not. That silence is not cosmetic: it is
// exactly how the SC2016 in work-item-contrib-opener.yml passed locally and
// red-mained every deploy. Warn on the weaker configuration explicitly.
if (workflowsTouched && has("actionlint") && !has("shellcheck")) {
	warnings.push(
		"actionlint ran WITHOUT shellcheck, so no `run:` block was shell-linted — brew install shellcheck",
	);
}

// Compatibility is checked in ops; the trailer records the coordinated change.
if (!fileArguments?.length) {
	const fallbackBase = pushRanges.length ? null : defaultPushBase(repoRoot);
	const shapeRanges = pushRanges.length
		? pushRanges
		: fallbackBase
			? [{ base: fallbackBase, head: "HEAD" }]
			: [];
	const shapeWarning = workerConfigShapeWarning(repoRoot, files, shapeRanges);
	if (shapeWarning) warnings.push(shapeWarning);
	if (pushesToCanonicalRepo(remoteUrl)) {
		const overlay = checkOpsOverlay(repoRoot, shapeRanges);
		warnings.push(...overlay.warnings);
		if (overlay.errors.length) {
			console.error(overlay.errors.join("\n"));
			process.exit(1);
		}
		const unlinked = missingWorkItemTrailers(repoRoot, shapeRanges);
		if (unlinked.length) {
			console.error(workItemTrailerError(unlinked));
			process.exit(1);
		}
	}
}

// scripts/dev/assigned-checks.ts asks which checks a tedi's commits need and
// runs each in its own sandbox. A check it cannot get must stop it, not warn.
if (args.has("--plan")) {
	if (profile !== "full" || pushRanges.length !== 1)
		throw new Error("A plan needs one exact range and the full profile");
	const plan = active
		// The workspace has no such script, so the hook skips this check too.
		.filter(
			({ optional, cmd: [, , , workspace, script] }) =>
				!optional ||
				JSON.parse(
					readFileSync(`${repoRoot}/${workspace}/package.json`, "utf8"),
				).scripts?.[script],
		)
		.flatMap((gate) => {
			if (gate.requires && !has(gate.requires))
				warnings.push(`${gate.name}: tool missing — ${gate.requires}`);
			const blocked = gate.precondition?.();
			if (blocked) warnings.push(`${gate.name}: ${blocked}`);
			const { name, cwd = repoRoot, cmd } = gate;
			// Some of these scripts import the change, so none may share a sandbox.
			return name.startsWith("lint:repo")
				? REPO_LINTS.map(([script, ...rest]) => ({
						name: `lint:repo ${script}`,
						cwd,
						cmd: ["bun", `scripts/${script}`, ...rest],
					}))
				: [{ name, cwd, cmd }];
		});
	if (warnings.length) throw new Error(warnings.join("\n"));
	console.log(JSON.stringify(plan));
	process.exit(0);
}

function writeLog(gate, output) {
	logDir ??= mkdtempSync(join(tmpdir(), "pre-push-"));
	const path = join(
		logDir,
		`${gate.name
			.replace(/[^A-Za-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.toLowerCase()}.log`,
	);
	writeFileSync(path, `${output}\n`);
	return path;
}

let stopped = false;

async function runGate(gate, index) {
	if (gate.requires && !has(gate.requires)) {
		warnings.push(`skipped ${gate.name}: tool missing — ${gate.requiresHint}`);
		finishProgress(gate.name, "skipped (tool missing)");
		return;
	}
	progress(`pre-push: ${gate.name} (${index + 1}/${active.length})`);
	const started = Date.now();
	// A gate may refuse before running when the environment guarantees an
	// unreadable failure. Reported as a failure, not a skip: the gate genuinely
	// did not verify anything.
	const blocked = gate.precondition?.();
	if (blocked) {
		ran += 1;
		// The environment refused the gate; the change was never examined.
		failures.push({
			gate,
			output: blocked,
			ms: Date.now() - started,
			kind: "infrastructure",
		});
		finishProgress(gate.name, "failed (precondition)", started);
		if (trainCandidate) stopped = true;
		return;
	}
	const apiParity =
		gate.name === "procedure parity API registries and MCP scope coverage";
	const timeoutMs =
		queuedPush || trainCandidate
			? pushLoadBudget(apiParity ? 150_000 : GATE_TIMEOUT_MS)
			: 6 * 60_000;
	const run = () =>
		runBoundedAsync(gate.cmd, timeoutMs - (Date.now() - started), {
			cwd: gate.cwd ?? repoRoot,
			env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
		});
	let result = await run();
	let output = stripAnsi(`${result.stdout}${result.stderr}`).trimEnd();
	if (
		result.status !== 0 &&
		result.status !== TIMED_OUT &&
		apiParity &&
		gateFailureKind({
			output,
			signal: result.signal,
			spawnFailed:
				result.error !== undefined ||
				result.status === 125 ||
				(result.status ?? 0) >= 128,
		}) === "infrastructure"
	) {
		// Loading API-router module graphs in the parity test's beforeAll is its
		// slow setup step. Retry one transient machine failure; assertions never
		// retry, and a second infrastructure failure still blocks the push.
		console.error(
			"pre-push: transient gate infrastructure failure; retrying once before refusing.",
		);
		result = await run();
		output = stripAnsi(`${result.stdout}${result.stderr}`).trimEnd();
	}
	// A missing script is not a failure for the per-workspace type-check sweep.
	if (
		result.status !== TIMED_OUT &&
		gate.optional &&
		/Script not found|Missing script/i.test(output)
	) {
		finishProgress(gate.name, "skipped (script missing)", started);
		return;
	}
	const timedOut =
		result.status === TIMED_OUT ||
		(result.status !== 0 && gateReportedTimeout(output));
	finishProgress(
		gate.name,
		timedOut ? "timed out" : result.status === 0 ? "passed" : "failed",
		started,
	);
	ran += 1;
	if (
		result.status === 0 &&
		gate.name === "lint:repo (architecture boundaries)"
	) {
		for (const line of output.split("\n")) {
			if (/^ok\s+scripts\/\S+.* \(\d+(?:\.\d+)?s\)$/.test(line))
				console.log(line);
		}
	}
	if (result.status !== 0) {
		failures.push({
			gate,
			output,
			ms: Date.now() - started,
			...(timedOut ? { timedOut: true } : {}),
			kind: gateFailureKind({
				output,
				signal: result.signal,
				spawnFailed:
					result.error !== undefined ||
					timedOut ||
					result.status === 125 ||
					(result.status ?? 0) >= 128,
			}),
		});
		if (gate.fatal) {
			warnings.push(
				`stopped after "${gate.name}": the remaining gates compare bytes from the installed toolchain and would mislead until it matches the lockfile`,
			);
			stopped = true;
		}
		// A rejected candidate will be rebuilt and fully gated before it can
		// push. Running more checks on this tree only delays that recovery.
		if (trainCandidate || timedOut) stopped = true;
	}
}

/**
 * The local gates only read the tree, so two run at a time: lint:repo beside
 * the rest. One already starts four processes, and a train stops at its first
 * failure, so neither gets more. CI's profiles include builds that write.
 */
const lanes = profile === "local-fast" && !trainCandidate ? 2 : 1;
const pending = [...active.entries()];
async function runPending() {
	while (!stopped && pending.length) {
		const [index, gate] = pending.shift();
		await runGate(gate, index);
	}
}
// The rest trust the toolchain that the fatal gate checks.
while (!stopped && pending[0]?.[1].fatal) {
	const [index, gate] = pending.shift();
	await runGate(gate, index);
}
await Promise.all(Array.from({ length: lanes }, runPending));
failures.sort((a, b) => active.indexOf(a.gate) - active.indexOf(b.gate));
progress("");

// Only a local push asks whether main is red: CI runs on main itself, and a
// `--files` caller has no commit to compare against.
const pushBase = pushRanges[0]?.base ?? defaultPushBase(repoRoot);
if (
	failures.length &&
	!process.env.CI &&
	!fileArguments?.length &&
	pushBase &&
	!/^0+$/.test(pushBase)
) {
	progress("pre-push: checking whether the push base fails the same gates");
	const started = Date.now();
	markBaseFailures(failures, {
		files,
		checkout: baseCheckout({ repoRoot, base: pushBase }),
	});
	if (trainCandidate || queuedPush)
		finishProgress("push base comparison", "checked", started);
	progress("");
}

const KIND_NOTE = {
	infrastructure:
		"timed out or hit a machine error, not a failed assertion: the change is not blamed; run the push again",
	main: "also fails on the push base without this change: wait for main to be fixed, then run the push again",
};

function localFailureExcerpt(lines) {
	const failureLines = [];
	const otherLines = [];
	let inFailure = false;
	for (const line of lines) {
		if (/^\s*ok(?:\s|$)/.test(line)) {
			inFailure = false;
			continue;
		}
		if (/^\s*(?:FAIL\b|✗|error\b)/i.test(line)) inFailure = true;
		(inFailure ? failureLines : otherLines).push(line);
	}
	return [...failureLines, ...otherLines].slice(0, SHOWN_LINES);
}

for (const { gate, output, ms, kind } of failures) {
	const lines = output.split("\n");
	// CI runners discard /tmp logs; keep the full failure in the job log.
	const shown = process.env.CI ? lines : localFailureExcerpt(lines);
	console.error(`\n✗ ${gate.name} (${formatDuration(ms)})`);
	for (const line of shown) console.error(`    ${line}`);
	if (lines.length > shown.length) {
		console.error(
			`    ... ${lines.length - shown.length} more lines, full log: ${writeLog(gate, output)}`,
		);
	}
	const fix = typeof gate.fix === "function" ? gate.fix(output) : gate.fix;
	if (KIND_NOTE[kind]) console.error(`  ${KIND_NOTE[kind]}`);
	else if (fix) console.error(`  fix: ${fix}`);
}
for (const warning of warnings) console.error(`\n⚠ ${warning}`);

const scope = files === null ? "all files" : `${files.length} changed file(s)`;
const elapsed = formatDuration(Date.now() - startedAll);
const pressure = readLoadPressure();
const pressureNote = describeLoadPressure(pressure);
const suffix = pressureNote ? ` — ${pressureNote}` : "";

if (failures.length === 0) {
	console.log(
		`pre-push: ${ran} gates passed in ${elapsed} (${scope})${suffix}`,
	);
	process.exit(0);
}

console.error(
	`\npre-push: ${failures.length} of ${ran} gates failed in ${elapsed} (${scope})${suffix}\n` +
		"These gates are the repository's validation; fix the failures before pushing.\n" +
		"Bypass: git push --no-verify",
);
// A contended machine fails gates that a quiet one passes, and the two look
// identical from here. Say so before anyone "fixes" a gate that was fine.
const advice = contentionAdvice(pressure);
if (advice) console.error(advice);
console.error(
	formatVerdict(
		overallVerdict(
			failures.map(({ gate, kind, timedOut }) => ({
				kind,
				gate: gate.name,
				timedOut,
			})),
		),
	),
);
process.exit(1);
