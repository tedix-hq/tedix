import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { affectedWorkspaces } from "./preflight-test-targets.mjs";
import { readQuarantine } from "./browser-quarantine.mjs";

export function testScriptShards(scripts, name, ancestors = []) {
	if (ancestors.includes(name)) throw new Error(`Cyclic test script: ${name}`);
	const references = scripts[name]
		.split("&&")
		.map((command) => /^bun run ([\w:.-]+)$/.exec(command.trim())?.[1]);
	if (references.some((reference) => !reference || !scripts[reference]))
		return [name];
	return references.flatMap((reference) =>
		testScriptShards(scripts, reference, [...ancestors, name]),
	);
}

const playwrightBrowsers = ["chromium", "firefox", "webkit"];
const sourceExtensions = ["", ".ts", ".tsx", ".mts", ".js", ".mjs"];

function resolveSource(from, specifier) {
	const base = resolve(dirname(from), specifier);
	for (const candidate of [
		...sourceExtensions.map((extension) => `${base}${extension}`),
		...sourceExtensions
			.slice(1)
			.map((extension) => join(base, `index${extension}`)),
	])
		if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
	return undefined;
}

// The plan runs before dependencies are installed. Mask prose without a parser,
// retaining quoted module specifiers for the import scans below.
function browserImportSource(source) {
	let output = "";
	const stack = [{ template: false, depth: 0 }];
	const literal =
		/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/y;
	for (let index = 0; index < source.length; index++) {
		const frame = stack.at(-1);
		const char = source[index];
		if (frame.template) {
			if (char === "\\") {
				output += "  ";
				index++;
				continue;
			}
			if (char === "`") stack.pop();
			if (char === "$" && source[index + 1] === "{") {
				stack.push({ template: false, depth: 0 });
				output += "  ";
				index++;
				continue;
			}
			output += /[\r\n]/.test(char) ? char : " ";
			continue;
		}
		literal.lastIndex = index;
		const match = literal.exec(source);
		if (match) {
			const text = match[0];
			const moduleSpecifier =
				(text[0] === '"' || text[0] === "'") &&
				/\b(?:from|import\s*\(?)\s*$/.test(output);
			output += moduleSpecifier ? text : text.replace(/[^\r\n]/g, " ");
			index += text.length - 1;
		} else if (char === "`") {
			stack.push({ template: true, depth: 0 });
			output += " ";
		} else {
			if (char === "{") frame.depth++;
			if (char === "}") {
				if (frame.depth === 0 && stack.length > 1) stack.pop();
				else frame.depth--;
			}
			output += char;
		}
	}
	return output;
}

// The browsers a file launches: names imported from Playwright by the file or
// by any module it reaches through relative imports.
export function sourceBrowsers(file, seen = new Set()) {
	// A missing file fails its own job when it runs; it needs no browser.
	if (seen.has(file) || !existsSync(file)) return [];
	seen.add(file);
	const source = browserImportSource(readFileSync(file, "utf8"));
	const browsers = new Set();
	for (const [, names] of source.matchAll(
		/import\s*\{([^}]*)\}\s*from\s*["'](?:playwright|playwright-core|@playwright\/test)["']/g,
	))
		for (const name of names.split(",")) {
			// `chromium as browser` still launches Chromium.
			const imported = name.trim().split(/\s+as\s+/)[0];
			if (playwrightBrowsers.includes(imported)) browsers.add(imported);
		}
	for (const [, specifier] of source.matchAll(
		// `from`, dynamic `import(...)` and side-effect `import "./setup"`.
		/(?:from\s*|import\s*(?:\(\s*)?)["'](\.{1,2}\/[^"']+)["']/g,
	)) {
		const imported = resolveSource(file, specifier);
		if (imported)
			for (const browser of sourceBrowsers(imported, seen))
				browsers.add(browser);
	}
	return [...browsers].sort();
}

// The Playwright browsers a package script needs, from the files its
// `bun <file> [<file>...]` commands run (a runner and the specs it is given),
// following `bun run <script>` references.
export function scriptBrowsers(workspaceRoot, scripts, name, ancestors = []) {
	if (ancestors.includes(name)) throw new Error(`Cyclic test script: ${name}`);
	if (!scripts[name]) throw new Error(`Unknown script: ${name}`);
	const browsers = new Set();
	for (const command of scripts[name].split("&&").map((part) => part.trim())) {
		const reference = /^bun run ([\w:.-]+)$/.exec(command)?.[1];
		// `bun <script> [args]`: CLI flags such as `--mode ci` must not hide the
		// browsers the script and any spec files it is given import.
		const args = command.split(/\s+/).slice(1);
		const isSource = (arg) =>
			!arg.startsWith("-") && /^[\w./-]+\.[mc]?[jt]sx?$/.test(arg);
		const files =
			command.startsWith("bun ") && isSource(args[0] ?? "")
				? args.filter(isSource)
				: [];
		const found = reference
			? scriptBrowsers(workspaceRoot, scripts, reference, [...ancestors, name])
			: files.flatMap((file) => sourceBrowsers(join(workspaceRoot, file)));
		for (const browser of found) browsers.add(browser);
	}
	return [...browsers].sort();
}

export function workspaceMatrix(root = ".") {
	const include = [];
	for (const directory of ["apps", "packages"]) {
		for (const entry of readdirSync(join(root, directory), {
			withFileTypes: true,
		})) {
			if (!entry.isDirectory()) continue;
			const workspace = `${directory}/${entry.name}`;
			let manifest;
			try {
				manifest = readFileSync(join(root, workspace, "package.json"), "utf8");
			} catch (error) {
				if (error.code === "ENOENT") continue;
				throw error;
			}
			const { scripts = {}, tedixCi } = JSON.parse(manifest);
			if (!scripts["test:run"] && !scripts["test:ci"] && !scripts["type-check"])
				continue;
			const testScript = scripts["test:ci"] ? "test:ci" : "test:run";
			if (tedixCi?.splitTestScripts && scripts[testScript]) {
				for (const [index, script] of testScriptShards(
					scripts,
					testScript,
				).entries()) {
					const count = tedixCi.testScriptShards?.[script] ?? 1;
					const browsers = scriptBrowsers(
						join(root, workspace),
						scripts,
						script,
					).join(" ");
					if (!Number.isInteger(count) || count < 1)
						throw new Error(`Invalid shard count for ${workspace} ${script}`);
					for (let shard = 1; shard <= count; shard++)
						include.push({
							workspace,
							test: true,
							testScript: script,
							...(count > 1 ? { shard: `${shard}/${count}` } : {}),
							...(browsers ? { browsers } : {}),
							types: index === 0 && shard === 1 && !!scripts["type-check"],
						});
				}
				continue;
			}
			const test = !!scripts[testScript];
			const browsers = test
				? scriptBrowsers(join(root, workspace), scripts, testScript).join(" ")
				: "";
			include.push({
				workspace,
				test,
				...(browsers ? { browsers } : {}),
				types: !!scripts["type-check"],
			});
		}
	}
	if (!include.length) throw new Error("No workspace checks discovered");
	return {
		include: include.sort((a, b) => a.workspace.localeCompare(b.workspace)),
	};
}

// Unknown paths and shared execution/configuration inputs deliberately run all checks.
// Under scripts/ that is only the CI machinery itself, the repo gates, the push
// machinery and the pre-push hook; every other scripts path is scoped to the
// workspaces that reach it (scriptsConsumers below) plus the repository lane.
const GLOBAL_INPUT =
	/^(?:package\.json$|(?:bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|(?:tsconfig[^/]*\.json|(?:vite|vitest)[^/]*\.config\.[^/]+)$|\.ox(?:lint|fmt)[^/]*$|\.github\/|\.githooks\/|scripts\/(?:ci\/|check-|lint-|dev\/push-)|packages\/api-contract\/|packages\/db\/(?:src\/schema|migrations|drizzle)(?:\/|$))/;
const DEPLOY_CONFIG =
	/(?:^|\/)(?:wrangler\.(?:jsonc?|toml)|cloudflare\.config\.[^/]+)$/;
const PROSE = /(?:^docs\/|\.mdx?$)/i;

// Files whose text can hold a path reference: sources, specs and manifests.
const REPO_SOURCE = /\.(?:[cm]?[jt]sx?|json)$/;
const SKIP_DIR = new Set([
	"node_modules",
	"dist",
	".wrangler",
	".cloudflare",
	".turbo",
	"coverage",
]);
// Any quoted relative path — imports, requires and literal joins such as
// `join(dir, "../x")` all declare a dependency on the resolved file.
const RELATIVE_REF = /["'`](\.{1,2}\/[^"'`\s]+)["'`]/g;
// A scripts/ path written `../../scripts/x` (in code or a package.json script)
// or `"scripts/x"` (joined with the repo root) — both spell the same file.
const SCRIPTS_REF = /(?:\.\.\/)*scripts\/[\w$@][\w./@$-]*/g;

function* repoSourceFiles(directory) {
	let entries;
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (!SKIP_DIR.has(entry.name)) yield* repoSourceFiles(path);
		} else if (entry.isFile() && REPO_SOURCE.test(entry.name)) {
			yield path;
		}
	}
}

/**
 * The workspace dirs whose files reference one of `files`, where each `file` is
 * a repo-relative path under `scripts/`. A reference is a relative import or
 * path specifier resolvable to the file, or a literal `scripts/...`/`../scripts/...`
 * spelling (which covers extensionless imports, `join(root, "scripts/x")` and
 * manifest `bun ../../scripts/x` commands). Reachability is transitive through
 * other scripts files: a helper's consumer is every workspace reaching a file
 * that imports it. Derived from the tree, never listed — a new consumer is
 * picked up automatically.
 */
export function scriptsConsumers(root, workspaceDirs, files) {
	// The changed file and the spellings a consumer can use for it: the exact
	// path, its extensionless form (`import "../scripts/x"`) and — for an index
	// file — its directory (`import "../scripts/x"` reaching `x/index.ts`).
	const wanted = new Set();
	for (const file of files) {
		wanted.add(file);
		const bare = file.replace(/\.[^/.]+$/, "");
		wanted.add(bare);
		if (bare.endsWith("/index")) wanted.add(bare.slice(0, -"/index".length));
	}
	// dependency -> files that reference it. Keys are resolved absolute paths
	// (relative refs and resolvable scripts spellings) or `scripts:<rel>`
	// (unresolvable literal spellings — the changed file is matched by string).
	const dependents = new Map();
	const addEdge = (key, consumer) => {
		const list = dependents.get(key) ?? [];
		list.push(consumer);
		dependents.set(key, list);
	};
	const rootAnchor = join(root, "package.json");
	for (const directory of [...workspaceDirs, "scripts"]) {
		for (const file of repoSourceFiles(join(root, directory))) {
			let text;
			try {
				text = readFileSync(file, "utf8");
			} catch {
				continue;
			}
			for (const [, specifier] of text.matchAll(RELATIVE_REF)) {
				const resolved = resolveSource(file, specifier);
				if (resolved) addEdge(resolved, file);
			}
			for (const [ref] of text.matchAll(SCRIPTS_REF)) {
				const rel = ref.replace(/^(?:\.\.\/)+/, "").replace(/[./]+$/, "");
				const resolved = resolveSource(rootAnchor, rel);
				addEdge(resolved ?? `scripts:${rel}`, file);
			}
		}
	}
	// Walk the reverse map from each changed file: every file reached is a
	// dependent, and its own dependents follow.
	const consumers = new Set();
	const seen = new Set();
	const queue = [...wanted].flatMap((file) => [
		join(root, file),
		`scripts:${file}`,
	]);
	while (queue.length) {
		const item = queue.pop();
		if (seen.has(item)) continue;
		seen.add(item);
		for (const consumer of dependents.get(item) ?? []) {
			const rel = relative(root, consumer);
			if (rel.startsWith("..")) continue;
			const owner = rel.split("/").slice(0, 2).join("/");
			if (workspaceDirs.includes(owner)) consumers.add(owner);
			queue.push(consumer);
		}
		if (!item.startsWith("scripts:")) {
			const rel = relative(root, item);
			if (rel.startsWith("scripts/")) queue.push(`scripts:${rel}`);
		}
	}
	return consumers;
}

export function suiteSelection(root, { eventName, files }) {
	const matrix = workspaceMatrix(root);
	const full = () => ({
		matrix,
		repository: true,
		scope: "full",
		officeEditors: true,
	});
	if (eventName !== "push" || files === null) return full();
	if (files.some((file) => GLOBAL_INPUT.test(file) || DEPLOY_CONFIG.test(file)))
		return full();
	const source = files.filter((file) => !PROSE.test(file));
	if (!source.length)
		return {
			matrix: { include: [] },
			repository: false,
			scope: "docs",
			officeEditors: false,
		};
	const manifests = new Map();
	for (const directory of ["apps", "packages"])
		for (const entry of readdirSync(join(root, directory), {
			withFileTypes: true,
		})) {
			if (!entry.isDirectory()) continue;
			const workspace = `${directory}/${entry.name}`;
			const path = join(root, workspace, "package.json");
			if (!existsSync(path)) continue;
			const manifest = JSON.parse(readFileSync(path, "utf8"));
			manifests.set(workspace, {
				name: manifest.name,
				deps: new Set(
					[
						"dependencies",
						"devDependencies",
						"peerDependencies",
						"optionalDependencies",
					].flatMap((key) => Object.keys(manifest[key] ?? {})),
				),
			});
		}
	const scriptFiles = source.filter((file) => file.startsWith("scripts/"));
	const scoped = source.filter((file) => !file.startsWith("scripts/"));
	if (
		scoped.some((file) => !manifests.has(file.split("/").slice(0, 2).join("/")))
	)
		return full();
	const affected = new Set(
		affectedWorkspaces(scoped, {
			workspaceDirs: [...manifests.keys()],
			readManifest: (workspace) => manifests.get(workspace),
			isRelevantWorkspace: () => true,
		}),
	);
	if (scriptFiles.length)
		for (const workspace of scriptsConsumers(
			root,
			[...manifests.keys()],
			scriptFiles,
		))
			affected.add(workspace);
	return {
		matrix: {
			include: matrix.include.filter((job) => affected.has(job.workspace)),
		},
		repository: scriptFiles.length > 0,
		scope: "affected",
		// The office editor bundles and the Tedix OS production build read only
		// apps/os and the packages it depends on.
		officeEditors: affected.has("apps/os"),
	};
}

// The push gate runs migration policy when global inputs change. Its policy
// job and its office editor job each run this plan themselves, beside the plan
// job, and skip their checks when repository or officeEditors is false. Verify
// checks workspace types. Manual full runs include the test matrices.
export const SUITE_LANES = ["full", "gate", "verify"];
export const REPOSITORY_CHECKS = ["onboarding", "scripts", "policy"];
export function laneSelection(plan, lane = "full") {
	if (!SUITE_LANES.includes(lane))
		throw new Error(`Unknown suite lane: ${lane}`);
	const checks = plan.repository ? REPOSITORY_CHECKS : [];
	if (lane === "full") return { ...plan, lane, checks };
	// suiteSelection already widens to a full plan whenever a push touches a
	// global input (schema, migrations, deploy config, workflows, scripts/ci,
	// lockfiles). Only full plans need the migration policy check.
	if (lane === "gate") {
		const policy = plan.scope === "full";
		return {
			...plan,
			lane,
			matrix: { include: [] },
			repository: policy,
			checks: policy ? ["policy"] : [],
		};
	}
	return {
		...plan,
		lane,
		matrix: {
			include: plan.matrix.include
				.filter(({ types }) => types)
				.map(({ workspace }) => ({ workspace })),
		},
		repository: false,
		checks: [],
	};
}

// Compare against a green ancestor, rather than the push parent: a docs push
// must not certify code from an earlier red or still-running push.
//
// Run history is read one page at a time, newest first, and the search stops
// at the first page that yields a green ancestor. The nearest green ancestor
// is almost always on page 1; reading all ten pages cost the push gate about
// 20 seconds. Stopping early can only pick a farther green ancestor, which
// widens the certified range, never narrows it.
export async function certificationFiles({
	repository,
	sha,
	runId,
	request,
	lane = "full",
	git = (args) =>
		execFileSync("git", args, {
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		}),
}) {
	const workflow =
		lane === "verify" ? "main-verify.yml" : "full-suite-hourly.yml";
	const aggregateName = lane === "verify" ? "Main verify" : "Main CI";
	const ancestors = git(["rev-list", "--first-parent", "--max-count=1000", sha])
		.trim()
		.split("\n");
	const seen = new Set();
	const green = new Map();
	const rejected = new Set();
	for (let page = 1; page <= 10; page++) {
		const result = await request(
			`/repos/${repository}/actions/workflows/${workflow}/runs?branch=main&per_page=100&page=${page}`,
		);
		for (const run of result.workflow_runs) {
			if (String(run.id) === String(runId) || seen.has(run.head_sha)) continue;
			seen.add(run.head_sha);
			if (
				run.status === "completed" &&
				run.conclusion === "success" &&
				run.head_branch === "main" &&
				run.head_repository?.full_name === repository
			)
				green.set(run.head_sha, run);
		}
		for (const ancestor of ancestors) {
			const run = green.get(ancestor);
			if (!run || rejected.has(ancestor)) continue;
			const jobs = [];
			for (let jobPage = 1; ; jobPage++) {
				const result = await request(
					`/repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${jobPage}`,
				);
				jobs.push(...result.jobs);
				if (result.jobs.length < 100) break;
			}
			const aggregate = jobs.filter((job) => job.name === aggregateName);
			if (aggregate.length !== 1 || aggregate[0].conclusion !== "success") {
				rejected.add(ancestor);
				continue;
			}
			return git([
				"diff",
				"--name-only",
				"--no-renames",
				"-z",
				ancestor,
				sha,
				"--",
			])
				.split("\0")
				.filter(Boolean);
		}
		if (result.workflow_runs.length < 100) break;
	}
	return null;
}

// A failed certification lookup — rate limit, 5xx, a lost fetch or a broken
// git read — must not red the run: the plan job's failure skips every lane and
// the aggregate fails. Null means scope discovery certifies the entire suite.
export async function certificationFilesOrFull(options) {
	try {
		return await certificationFiles(options);
	} catch (error) {
		console.log(
			`::warning::Certification range lookup failed (${error.message}); certifying the full suite`,
		);
		return null;
	}
}

export function ciFailureLine(job) {
	const steps = (job.steps ?? [])
		.filter((step) =>
			["failure", "timed_out", "action_required"].includes(step.conclusion),
		)
		.map((step) => [step.name, step.conclusion]);
	const signature = steps.length
		? ` | ${JSON.stringify(steps).slice(0, 1000)}`
		: "";
	return `${job.name}: ${job.conclusion} ${job.html_url}${signature}`;
}

export function ciObservation({ projectId, repository, run, jobs }) {
	if (
		run.path !== ".github/workflows/full-suite-hourly.yml" ||
		run.head_branch !== "main" ||
		run.head_repository?.full_name !== repository ||
		!["failure", "success"].includes(run.conclusion)
	)
		throw new Error("Not a completed main full-suite run");
	if (!/^[a-f0-9]{40}$/.test(run.head_sha))
		throw new Error("An exact commit is required");
	const failed = jobs.filter((job) =>
		["failure", "timed_out", "action_required"].includes(job.conclusion),
	);
	if (run.conclusion === "failure" && !failed.length)
		throw new Error("Failed run has no failing jobs");
	return {
		projectId,
		repository,
		branch: "main",
		sha: run.head_sha,
		occurredAt: run.updated_at,
		kind: run.conclusion === "success" ? "ci_green" : "ci_red",
		surface: "full-suite-hourly",
		paths: [],
		commands: "Every workspace: bun run test:run + bun run type-check",
		summary:
			`Full suite ${run.conclusion === "success" ? "passed" : "failed"} at ${run.head_sha}\n${failed.map(ciFailureLine).join("\n")}`.slice(
				0,
				24000,
			),
		evidenceUrl: run.html_url,
	};
}

export async function githubRequest(path, env = process.env) {
	const response = await fetch(
		`${env.GITHUB_API_URL || "https://api.github.com"}${path}`,
		{
			headers: {
				Authorization: `Bearer ${env.GITHUB_TOKEN}`,
				Accept: "application/vnd.github+json",
			},
		},
	);
	if (!response.ok)
		throw new Error(`GitHub request failed (${response.status})`);
	return response.json();
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href &&
	process.argv[2] === "browsers"
) {
	// node scripts/ci/full-suite-hourly.mjs browsers <workspace> <script>
	const [, , , workspace, script] = process.argv;
	const { scripts = {} } = JSON.parse(
		readFileSync(join(workspace, "package.json"), "utf8"),
	);
	console.log(
		`browsers=${scriptBrowsers(workspace, scripts, script).join(" ")}`,
	);
} else if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	readQuarantine();
	const env = process.env;
	const runners = JSON.parse(
		env.FULL_SUITE_RUNNER_LABELS || '["ubuntu-latest"]',
	);
	if (
		!Array.isArray(runners) ||
		!runners.length ||
		runners.some((label) => typeof label !== "string" || !label.trim())
	)
		throw new Error(
			"FULL_SUITE_RUNNER_LABELS must be a nonempty JSON array of runner labels",
		);
	const files =
		env.GITHUB_EVENT_NAME === "push"
			? await certificationFilesOrFull({
					repository: env.GITHUB_REPOSITORY,
					sha: env.GITHUB_SHA,
					runId: env.GITHUB_RUN_ID,
					request: githubRequest,
					lane: env.SUITE_LANE || "full",
				})
			: null;
	const plan = laneSelection(
		suiteSelection(".", { eventName: env.GITHUB_EVENT_NAME, files }),
		env.SUITE_LANE || "full",
	);
	appendFileSync(
		env.GITHUB_OUTPUT,
		`matrix=${JSON.stringify(plan.matrix)}\nworkspace=${plan.matrix.include.length > 0}\nrepository=${plan.repository && plan.checks.length > 0}\nchecks=${JSON.stringify(plan.checks)}\nlane=${plan.lane}\nchanged-files=${JSON.stringify(files ?? [])}\ncertified-range=${files !== null}\noffice-editors=${plan.officeEditors}\nrunners=${JSON.stringify(runners)}\n`,
	);
	appendFileSync(
		env.GITHUB_STEP_SUMMARY,
		`Main ${env.GITHUB_SHA}: ${plan.matrix.include.length} workspace shards; repository=${plan.repository}; scope=${plan.scope}\n`,
	);
}
