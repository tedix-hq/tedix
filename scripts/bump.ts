// One dependency workflow for humans and agents. NCU owns version selection;
// the existing pre-push runner owns validation. Full output stays in run logs.
import { spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdits, modify } from "jsonc-parser";
import { CMS_TEMPLATE_SLUGS } from "../packages/api-contract/src/schemas/cms-template";
import { detachedGitEnv } from "./oss/git-env";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
if (args.includes("--help") || args.includes("-h")) {
	console.log(`Usage: bun scripts/bump.ts [--interactive | --check | --verify] [ncu options]

Default: update to latest releases, including majors, prepare, and validate.
--interactive  Preselect patches and filter incompatible peer upgrades.
--check        Show available updates without changing files.
--verify       Prepare and validate existing changes without querying versions.
Pinned GitHub Action SHAs in .github/, root overrides and prerelease catalog
pins follow their latest release
(--interactive holds major updates). Requires an authenticated gh CLI.
Other options (e.g. --filter, --target) are passed to NCU.
Full logs and a JSON result are saved in the printed temporary directory.`);
	process.exit(0);
}
const check = args.includes("--check");
const verify = args.includes("--verify");
const interactive = args.includes("--interactive") || args.includes("-i");
if ([check, verify, interactive].filter(Boolean).length > 1) {
	console.error("Choose only one of --check, --verify, or --interactive.");
	process.exit(1);
}
const ncuArgs = args.filter(
	(arg) => !["--check", "--verify", "-u", "--upgrade"].includes(arg),
);
const rootResult = spawnSync("git", ["rev-parse", "--show-toplevel"], {
	encoding: "utf8",
	env: detachedGitEnv(),
});
if (rootResult.status !== 0) throw new Error("Run bump inside a Git checkout.");
const root = rootResult.stdout.trim();
const templates = CMS_TEMPLATE_SLUGS.map(
	(slug) => `apps/cms/templates/${slug}`,
);
const logDir = mkdtempSync(join(tmpdir(), "tedix-bump-"));
const reportPath = join(logDir, "result.json");
const report: {
	status: "running" | "passed" | "failed";
	changedFiles: string[];
	preExistingFiles: string[];
	newlyChangedFiles: string[];
	updates: Record<string, unknown>;
	deferredSelections: {
		file: string;
		name: string;
		selected: string;
		retained: string;
		reason: string;
	}[];
	alignedOverrides: { name: string; from: string; to: string }[];
	selectionBackup?: string;
	error?: string;
	steps: {
		name: string;
		command: string[];
		log: string;
		exitCode: number | null;
		signal: string | null;
		durationMs: number;
	}[];
} = {
	status: "running",
	changedFiles: [],
	preExistingFiles: [],
	newlyChangedFiles: [],
	updates: {},
	deferredSelections: [],
	alignedOverrides: [],
	steps: [],
};
const saveReport = () =>
	writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`bump: logs and result: ${logDir}`);
saveReport();

function changedFiles() {
	return [
		["diff", "--name-only", "-z", "HEAD"],
		["ls-files", "--others", "--exclude-standard", "-z"],
	].flatMap((command) => {
		const result = spawnSync("git", command, {
			cwd: root,
			env: detachedGitEnv(),
			encoding: "utf8",
		});
		if (result.status !== 0)
			throw new Error(`git ${command.join(" ")} failed: ${result.stderr}`);
		return result.stdout.split("\0").filter(Boolean);
	});
}

const preExistingFiles = changedFiles();
const preExistingSet = new Set(preExistingFiles);
report.preExistingFiles = preExistingFiles;
if (preExistingFiles.length) {
	console.log(
		`bump: ${preExistingFiles.length} existing changed file(s)${check ? " in checkout" : " will also be checked"}:`,
	);
	for (const file of preExistingFiles.slice(0, 12)) console.log(`  ${file}`);
	if (preExistingFiles.length > 12)
		console.log(`  …and ${preExistingFiles.length - 12} more in result.json`);
}
saveReport();

const vitestFamily = (name: string) =>
	name === "vitest" || name.startsWith("@vitest/");

// The catalog `vitest`, the root `@vitest/*` overrides, and the Vitest that
// vite-plus bundles are one family: the Cloudflare Worker pool resolves worker
// modules through Vite, so a mismatched member breaks every workerd suite at
// load time even when the catalog Vitest itself is in the pool's peer range.
function vitestWorkerPool() {
	const rootManifest = JSON.parse(
		readFileSync(join(root, "package.json"), "utf8"),
	) as { catalog?: Record<string, string>; overrides?: Record<string, string> };
	const version = rootManifest.catalog?.vitest;
	const consumerManifestPath = join(root, "apps/tedi-runtime/package.json");
	if (!version || !existsSync(consumerManifestPath)) return null;
	const consumer = JSON.parse(readFileSync(consumerManifestPath, "utf8")) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	if (
		!consumer.dependencies?.["@cloudflare/vitest-plugin"] &&
		!consumer.devDependencies?.["@cloudflare/vitest-plugin"]
	)
		return null;
	const poolManifestPath = join(
		root,
		"apps/tedi-runtime/node_modules/@cloudflare/vitest-plugin/package.json",
	);
	if (!existsSync(poolManifestPath))
		throw new Error(
			"Worker test pool is declared but not installed in apps/tedi-runtime; rerun bun install.",
		);
	const pool = JSON.parse(readFileSync(poolManifestPath, "utf8")) as {
		version?: string;
		peerDependencies?: Record<string, string>;
	};
	const peers = Object.entries(pool.peerDependencies ?? {}).filter(([name]) =>
		vitestFamily(name),
	);
	const required = pool.peerDependencies?.vitest;
	const overrides = Object.fromEntries(
		Object.entries(rootManifest.overrides ?? {}).filter(([name]) =>
			name.startsWith("@vitest/"),
		),
	);
	return {
		version,
		required,
		poolVersion: pool.version ?? "installed",
		overrides,
		vitePlus: rootManifest.catalog?.["vite-plus"],
		compatible: (candidate: string) =>
			peers.every(([, range]) => Bun.semver.satisfies(candidate, range)),
	};
}

// The Vitest bundled by the installed vite-plus. `current` is false while
// node_modules still holds a different vite-plus than the catalog selects, in
// which case the next install decides and the bundle is not judged yet.
function vitePlusBundle(catalogVitePlus: string | undefined) {
	const manifestPath = join(root, "node_modules/vite-plus/package.json");
	if (!existsSync(manifestPath)) return null;
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		version?: string;
		dependencies?: Record<string, string>;
	};
	const vitest = manifest.dependencies?.vitest;
	if (!vitest || !manifest.version) return null;
	return {
		version: manifest.version,
		vitest,
		current:
			!catalogVitePlus ||
			Bun.semver.satisfies(manifest.version, catalogVitePlus),
	};
}

function checkVitestWorkerPool() {
	const pool = vitestWorkerPool();
	if (!pool) return;
	const { version, required, poolVersion } = pool;
	if (required && !pool.compatible(version)) {
		throw new Error(
			`Vitest ${version} is outside @cloudflare/vitest-plugin ${poolVersion}'s peer range ${required}. Select a compatible Vitest version before running Worker tests.`,
		);
	}
	const misaligned = Object.entries(pool.overrides).filter(
		([, pinned]) => pinned !== version,
	);
	if (misaligned.length) {
		throw new Error(
			`Root overrides ${misaligned.map(([name, pinned]) => `${name}@${pinned}`).join(", ")} do not match the catalog Vitest ${version}. The @vitest family moves together.`,
		);
	}
	const bundle = vitePlusBundle(pool.vitePlus);
	if (bundle?.current && required && !pool.compatible(bundle.vitest)) {
		throw new Error(
			`Vite+ ${bundle.version} bundles Vitest ${bundle.vitest}, outside @cloudflare/vitest-plugin ${poolVersion}'s peer range ${required}. Hold Vite+ until the Worker pool supports that Vitest major.`,
		);
	}
}

/**
 * Every `patchedDependencies` entry in the root and template manifests, with
 * the range each manifest now selects. Bun skips a patch whose version no
 * longer resolves, so an update silently drops it.
 */
function patchedDependencies() {
	return ["", ...templates].flatMap((dir) => {
		const manifest = JSON.parse(
			readFileSync(join(root, dir, "package.json"), "utf8"),
		) as Record<string, Record<string, string> | undefined>;
		return Object.entries(manifest.patchedDependencies ?? {}).map(
			([key, patch]) => {
				const at = key.lastIndexOf("@");
				const name = key.slice(0, at);
				const range =
					manifest.catalog?.[name] ??
					manifest.dependencies?.[name] ??
					manifest.devDependencies?.[name];
				return {
					name,
					version: key.slice(at + 1),
					patch: join(dir, patch),
					range,
				};
			},
		);
	});
}

function stalePatches() {
	return patchedDependencies().filter(
		({ version, range }) =>
			range !== undefined && range.replace(/^[~^]/, "") !== version,
	);
}

function emdashEncryptionWired() {
	const manifestPath = join(root, "apps/cms-runtime/package.json");
	if (!existsSync(manifestPath)) return true;
	const entryPath = join(root, "apps/cms-runtime/src/tenant-entrypoint.ts");
	const configPath = join(root, "apps/cms-runtime/cloudflare.config.ts");
	const examplePath = join(root, "apps/cms-runtime/.env.example");
	// The deployed modes declare the key as a Worker secret; cf deletes any live
	// secret the config does not declare.
	const declaresSecret =
		existsSync(configPath) &&
		/\bEMDASH_ENCRYPTION_KEY:\s*bindings\.secret\(\)/.test(
			readFileSync(configPath, "utf8"),
		);
	return (
		existsSync(entryPath) &&
		readFileSync(entryPath, "utf8").includes("EMDASH_ENCRYPTION_KEY") &&
		existsSync(examplePath) &&
		readFileSync(examplePath, "utf8").includes("EMDASH_ENCRYPTION_KEY") &&
		declaresSecret
	);
}

function checkEmdashEncryptionWiring() {
	const manifestPath = join(root, "apps/cms-runtime/package.json");
	if (!existsSync(manifestPath)) return;
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		dependencies?: Record<string, string>;
	};
	const range = manifest.dependencies?.emdash;
	const match = range?.match(/^[~^]?(\d+)\.(\d+)\.(\d+)/);
	if (!match) return;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	if (major === 0 && minor < 39) return;
	if (!emdashEncryptionWired()) {
		throw new Error(
			`Emdash ${range} needs EMDASH_ENCRYPTION_KEY in cms-runtime/.env.example, as a bindings.secret() in cms-runtime/cloudflare.config.ts, and the tenant env wiring in src/index.ts. Verify production secret provisioning and a secret-setting write/read separately before release.`,
		);
	}
}

// GitHub Actions are pinned as `uses: owner/repo[/path]@<40-hex sha> # vX[.Y.Z]`.
// Pull requests are disabled here, so Dependabot/Renovate cannot deliver
// updates; this step resolves each action's newest stable release to a commit
// and rewrites the pin and its comment (keeping the comment's precision).
// --interactive takes only same-major updates; the default takes majors too.
const actionPinPattern =
	/^(\s*(?:-\s+)?uses:\s*)([\w.-]+\/[\w.-]+)((?:\/[^@\s]+)?)@([0-9a-f]{40})(\s*#\s*(v?\d[\w.-]*))?[ \t]*$/gm;

function actionFiles() {
	const result = spawnSync(
		"git",
		[
			"ls-files",
			"-z",
			":(glob).github/workflows/*.yml",
			":(glob).github/workflows/*.yaml",
			":(glob).github/actions/**/action.yml",
			":(glob).github/actions/**/action.yaml",
		],
		{ cwd: root, env: detachedGitEnv(), encoding: "utf8" },
	);
	if (result.status !== 0) throw new Error("Could not list workflow files.");
	return result.stdout.split("\0").filter(Boolean);
}

function ghApi(path: string) {
	return new Promise<unknown>((resolve, reject) => {
		const child = spawn("gh", ["api", path], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data: Buffer) => (stdout += data));
		child.stderr.on("data", (data: Buffer) => (stderr += data));
		child.once("error", reject);
		child.once("close", (code) =>
			code === 0
				? resolve(JSON.parse(stdout))
				: reject(new Error(`gh api ${path}: ${stderr.trim()}`)),
		);
	});
}

const semverOf = (tag: string) => {
	const parts = tag.replace(/^v/, "").split(".");
	while (parts.length < 3) parts.push("0");
	return parts.join(".");
};

async function latestActionRelease(repo: string) {
	const releases = (await ghApi(`repos/${repo}/releases?per_page=50`)) as {
		tag_name: string;
		draft: boolean;
		prerelease: boolean;
	}[];
	const tags = releases
		.filter(
			(r) => !r.draft && !r.prerelease && /^v\d+(\.\d+)*$/.test(r.tag_name),
		)
		.map((r) => r.tag_name)
		.sort((a, b) => Bun.semver.order(semverOf(b), semverOf(a)));
	if (!tags[0]) return null;
	const commit = (await ghApi(`repos/${repo}/commits/${tags[0]}`)) as {
		sha: string;
	};
	return { tag: tags[0], sha: commit.sha };
}

async function updateActionPins(apply: boolean, sameMajorOnly: boolean) {
	const files = actionFiles();
	const sources = new Map(
		files.map((file) => [file, readFileSync(join(root, file), "utf8")]),
	);
	const repos = new Set<string>();
	for (const source of sources.values())
		for (const match of source.matchAll(actionPinPattern)) repos.add(match[2]!);
	if (!repos.size) return;
	console.log(`bump: checking ${repos.size} pinned GitHub Action(s)…`);
	const latest = new Map<string, { tag: string; sha: string } | null>();
	await Promise.all(
		[...repos].map(async (repo) => {
			try {
				latest.set(repo, await latestActionRelease(repo));
			} catch (error) {
				console.log(
					`  ${repo}: could not resolve the latest release (${error instanceof Error ? error.message : error})`,
				);
			}
		}),
	);
	const changes: Record<string, string> = {};
	for (const [file, original] of sources) {
		const source = original.replace(
			actionPinPattern,
			(line, prefix, repo, path, sha, _comment, version?: string) => {
				const release = latest.get(repo);
				if (!release || release.sha === sha) return line;
				const major = (tag: string) => tag.replace(/^v/, "").split(".")[0];
				const precision = version?.replace(/^v/, "").split(".").length ?? 3;
				const tag = `v${release.tag.replace(/^v/, "").split(".").slice(0, precision).join(".")}`;
				const key = `${repo}${path}`;
				const held =
					sameMajorOnly && version && major(version) !== major(release.tag);
				changes[key] ??=
					version === release.tag
						? `${version} now resolves to ${release.sha.slice(0, 7)} (was ${sha.slice(0, 7)})`
						: `${version ?? sha.slice(0, 7)} → ${release.tag}${held ? " (major; held, run bump:latest)" : ""}`;
				if (!apply || held) return line;
				return `${prefix}${repo}${path}@${release.sha} # ${tag}`;
			},
		);
		if (apply && source !== original) writeFileSync(join(root, file), source);
	}
	report.updates["GitHub Actions"] = changes;
	if (!Object.keys(changes).length)
		console.log("bump: pinned GitHub Actions are current.");
	for (const [key, change] of Object.entries(changes))
		console.log(`  ${key}: ${change}`);
	saveReport();
}

// NCU ignores root `overrides` and only moves a prerelease catalog pin to a
// newer `latest`, so both would silently go stale. A prerelease pin follows
// its own channel's dist-tag (e.g. `beta`) when `latest` is behind it.
async function updateRootPins(apply: boolean, sameMajorOnly: boolean) {
	const source = readFileSync(join(root, "package.json"), "utf8");
	const manifest = JSON.parse(source) as Record<string, Record<string, string>>;
	const pins = [
		...Object.entries(manifest.overrides ?? {})
			.filter(([name]) => !vitestFamily(name))
			.map(([name, pinned]) => ["overrides", name, pinned] as const),
		...Object.entries(manifest.catalog ?? {})
			.filter(([, pinned]) => pinned.includes("-"))
			.map(([name, pinned]) => ["catalog", name, pinned] as const),
	].filter(([, , pinned]) => /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(pinned));
	const changes: Record<string, string> = {};
	let next = source;
	const format = { formattingOptions: { insertSpaces: false, tabSize: 1 } };
	await Promise.all(
		pins.map(async ([section, name, pinned]) => {
			// `undici@^7` pins one major of a package; follow that range, not latest.
			const at = name.lastIndexOf("@");
			const range = at > 0 ? name.slice(at + 1) : null;
			const pkg = range ? name.slice(0, at) : name;
			const response = await fetch(
				range
					? `https://registry.npmjs.org/${pkg}`
					: `https://registry.npmjs.org/-/package/${pkg}/dist-tags`,
				range
					? { headers: { Accept: "application/vnd.npm.install-v1+json" } }
					: undefined,
			);
			if (!response.ok) {
				console.log(`  ${name}: could not read versions (${response.status})`);
				return;
			}
			const tags: Record<string, string | undefined> = range
				? {
						latest: Object.keys(
							((await response.json()) as { versions: object }).versions,
						)
							.filter(
								(version) =>
									!version.includes("-") &&
									Bun.semver.satisfies(version, range),
							)
							.sort((a, b) => Bun.semver.order(b, a))[0],
					}
				: ((await response.json()) as Record<string, string>);
			const channel = pinned.split("-")[1]?.split(".")[0];
			const ncuMovesIt =
				section === "catalog" &&
				Boolean(tags.latest) &&
				Bun.semver.order(tags.latest!, pinned) > 0;
			if (ncuMovesIt) return;
			const target = [tags.latest, channel && tags[channel]]
				.filter((version): version is string => Boolean(version))
				.filter((version) => Bun.semver.order(version, pinned) > 0)
				.sort((a, b) => Bun.semver.order(b, a))[0];
			if (!target) return;
			const held =
				sameMajorOnly && target.split(".")[0] !== pinned.split(".")[0];
			changes[`${section}.${name}`] =
				`${pinned} → ${target}${held ? " (major; held, run bump:latest)" : ""}`;
			if (apply && !held)
				next = applyEdits(next, modify(next, [section, name], target, format));
		}),
	);
	if (next !== source) writeFileSync(join(root, "package.json"), next);
	report.updates["Root overrides and prerelease pins"] = changes;
	for (const [key, change] of Object.entries(changes))
		console.log(`  ${key}: ${change}`);
	saveReport();
}

const originalManifests: Record<string, string> = {};
// Reverts selections the repo cannot take yet and aligns the @vitest overrides
// with the catalog Vitest. Returns the manifests it rewrote in this call, so a
// caller that already installed knows to install again.
function deferIncompatibleSelections() {
	const pool = vitestWorkerPool();
	const deferVitest = Boolean(pool?.required && !pool.compatible(pool.version));
	const bundle = pool ? vitePlusBundle(pool.vitePlus) : null;
	const deferVitePlus = Boolean(
		pool?.required && bundle?.current && !pool.compatible(bundle.vitest),
	);
	const alignOverrides = Boolean(
		pool &&
		Object.values(pool.overrides).some((pinned) => pinned !== pool.version),
	);
	const rewritten: string[] = [];
	if (!deferVitest && !deferVitePlus && !alignOverrides) return rewritten;
	const manifests = new Set(
		changedFiles().filter((file) => file.endsWith("package.json")),
	);
	if (deferVitest || deferVitePlus || alignOverrides)
		manifests.add("package.json");
	const format = { formattingOptions: { insertSpaces: false, tabSize: 1 } };
	for (const file of manifests) {
		const baseline = spawnSync("git", ["show", `HEAD:${file}`], {
			cwd: root,
			env: detachedGitEnv(),
			encoding: "utf8",
		});
		if (baseline.status !== 0) continue;
		const previous = JSON.parse(baseline.stdout) as Record<
			string,
			Record<string, string>
		>;
		const original = readFileSync(join(root, file), "utf8");
		let source = original;
		const current = JSON.parse(source) as Record<
			string,
			Record<string, string>
		>;
		for (const section of [
			"catalog",
			"dependencies",
			"devDependencies",
			"optionalDependencies",
			"peerDependencies",
		]) {
			for (const [name, selected] of Object.entries(current[section] ?? {})) {
				const rootCatalog = file === "package.json" && section === "catalog";
				const reason =
					deferVitest && rootCatalog && name === "vitest"
						? "Worker pool peer range"
						: deferVitePlus &&
							  rootCatalog &&
							  (name === "vite-plus" || name === "vite")
							? "Vite+ bundles Vitest outside the Worker pool peer range"
							: null;
				if (!reason) continue;
				const retained = previous[section]?.[name];
				if (!retained || retained === selected) continue;
				if (name === "vitest" && pool?.required && !pool.compatible(retained))
					continue;
				source = applyEdits(
					source,
					modify(source, [section, name], retained, format),
				);
				report.deferredSelections.push({
					file,
					name,
					selected,
					retained,
					reason,
				});
				console.log(
					`bump: deferred ${name} ${selected} → ${retained} in ${file} (${reason})`,
				);
			}
		}
		if (file === "package.json") {
			const catalogVitest = (
				JSON.parse(source) as { catalog?: Record<string, string> }
			).catalog?.vitest;
			for (const [name, pinned] of Object.entries(current.overrides ?? {})) {
				if (!name.startsWith("@vitest/") || !catalogVitest) continue;
				if (pinned === catalogVitest) continue;
				source = applyEdits(
					source,
					modify(source, ["overrides", name], catalogVitest, format),
				);
				report.alignedOverrides.push({ name, from: pinned, to: catalogVitest });
				console.log(
					`bump: aligned override ${name} ${pinned} → ${catalogVitest} (Vitest family follows the catalog)`,
				);
			}
		}
		if (source !== original) {
			originalManifests[file] ??= original;
			rewritten.push(file);
			writeFileSync(join(root, file), source);
		}
	}
	if (Object.keys(originalManifests).length) {
		report.selectionBackup = join(logDir, "deferred-manifests.json");
		writeFileSync(
			report.selectionBackup,
			`${JSON.stringify(originalManifests, null, 2)}\n`,
		);
		saveReport();
		console.log(`bump: original selections saved in ${report.selectionBackup}`);
	}
	checkVitestWorkerPool();
	checkEmdashEncryptionWiring();
	return rewritten;
}

function describeCommand(command: string[]) {
	const filesIndex = command.indexOf("--files");
	return filesIndex < 0
		? command.join(" ")
		: `${command.slice(0, filesIndex).join(" ")} --files (${command.length - filesIndex - 1} paths; full command in result.json)`;
}

async function run(name: string, command: string[], visible = false) {
	const log = join(logDir, `${report.steps.length + 1}.log`);
	const fd = openSync(log, "w");
	const started = Date.now();
	let stdout = "";
	console.log(`bump: ${name}…`);
	const step: (typeof report.steps)[number] = {
		name,
		command,
		log,
		exitCode: null,
		signal: null,
		durationMs: 0,
	};
	report.steps.push(step);
	saveReport();
	// A visible step owns the terminal (interactive ncu prompts); progress lines
	// would scroll the prompt away and read as work in progress.
	const timer = visible
		? undefined
		: setInterval(
				() =>
					console.log(
						`bump: ${name}… ${Math.round((Date.now() - started) / 1000)}s`,
					),
				30_000,
			);
	try {
		const result = await new Promise<{
			code: number | null;
			signal: string | null;
		}>((resolve, reject) => {
			const child = spawn(command[0]!, command.slice(1), {
				cwd: root,
				stdio: visible ? "inherit" : ["ignore", "pipe", fd],
				env: visible
					? process.env
					: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
			});
			child.stdout?.on("data", (data: Buffer) => {
				writeSync(fd, data);
				if (command.includes("--jsonUpgraded")) stdout += data.toString();
			});
			child.once("error", reject);
			child.once("close", (code, signal) => resolve({ code, signal }));
		});
		step.exitCode = result.code;
		step.signal = result.signal;
		if (result.code !== 0) {
			throw new Error(
				`${name} failed (${result.signal ?? `exit ${result.code}`}). Command: ${describeCommand(command)}`,
			);
		}
		console.log(`bump: ${name}: passed`);
		return stdout;
	} catch (error) {
		const output = readFileSync(log, "utf8").trim();
		if (name === "Validate with pre-push gates") {
			const failures = [...output.matchAll(/^✗ (.+)$/gm)].map((match) =>
				match[1]!.trim(),
			);
			if (failures.length)
				console.error(`bump: blocked by ${failures.join("; ")}`);
		}
		if (output) console.error(output.split("\n").slice(-40).join("\n"));
		console.error(
			visible ? "See the command output above." : `Full output: ${log}`,
		);
		throw error;
	} finally {
		clearInterval(timer);
		closeSync(fd);
		step.durationMs = Date.now() - started;
		saveReport();
	}
}

async function update(name: string, command: string[]) {
	const output = await run(name, command, interactive);
	if (!interactive) {
		const upgrades: Record<string, unknown> = JSON.parse(output);
		report.updates[name] = upgrades;
		for (const [key, value] of Object.entries(upgrades)) {
			if (
				typeof value === "object" &&
				value !== null &&
				!Object.keys(value).length
			)
				continue;
			console.log(
				`  ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
			);
		}
	}
}

try {
	if (!check) deferIncompatibleSelections();
	if (!verify) {
		await updateActionPins(!check, interactive);
		await updateRootPins(!check, interactive);
		// NCU evaluates peers within each manifest. The catalog's Vitest pin and
		// the Worker pool declaration live in different manifests.
		const pool = interactive ? vitestWorkerPool() : null;
		const nextVitestMajor = pool?.version.match(/^(\d+)/);
		const holdVitest = Boolean(
			pool?.required &&
			nextVitestMajor &&
			!pool.compatible(`${Number(nextVitestMajor[1]) + 1}.0.0`),
		);
		if (holdVitest)
			console.log(
				`bump: holding Vitest and Vite+ (which bundles Vitest) until @cloudflare/vitest-plugin supports the next major (currently ${pool!.required}).`,
			);
		const patched = interactive
			? [...new Set(patchedDependencies().map(({ name }) => name))]
			: [];
		if (patched.length)
			console.log(
				`bump: holding patched ${patched.join(", ")}; port each patch with bun run bump:latest.`,
			);
		const options = [
			"--packageManager",
			"bun",
			// This script runs `bun install` itself after every update step. Left at
			// its default, interactive ncu ends with a "Run bun install?" prompt
			// that waits for an answer the step never asks the user for.
			"--install",
			"never",
			"--target",
			"latest",
			...(interactive ? ["--interactiveSelect", "patch"] : []),
			...(interactive ? ["--peer"] : []),
			...(holdVitest || patched.length
				? [
						"--reject",
						[
							...(holdVitest ? ["vitest", "vite-plus", "vite"] : []),
							...patched,
						].join(","),
					]
				: []),
			...ncuArgs,
			...(check ? [] : ["--upgrade"]),
			...(interactive ? [] : ["--jsonUpgraded"]),
		];
		await update("Workspaces and catalog", [
			"bunx",
			"--no-install",
			"ncu",
			"--workspaces",
			...options,
		]);
		for (const template of templates) {
			await update(`CMS template ${template}`, [
				"bunx",
				"--no-install",
				"ncu",
				"--packageFile",
				`${template}/package.json`,
				...options,
			]);
		}
		if (!check) deferIncompatibleSelections();
	}
	const dependencyChanges = changedFiles().some((file) =>
		/(^|\/)(package\.json|bun\.lock)$/.test(file),
	);
	if (!check && (verify || dependencyChanges)) {
		const stale = stalePatches();
		if (stale.length)
			throw new Error(
				`Bun skips a patch once its version no longer resolves. Port each patch to the selected version, rename it and its patchedDependencies key, then run bun run bump:verify:\n${stale.map(({ patch, version, range }) => `  ${patch} targets ${version}; the manifest selects ${range}`).join("\n")}`,
			);
		deferIncompatibleSelections();
		await run("Install workspace dependencies", ["bun", "install"]);
		// Only an installed vite-plus reveals the Vitest it bundles; a selection
		// that overshoots the Worker pool is reverted and installed again.
		if (deferIncompatibleSelections().length)
			await run("Install deferred selections", ["bun", "install"]);
		checkVitestWorkerPool();
		for (const template of templates) {
			await run(`Install ${template}`, ["bun", "install", "--cwd", template]);
		}
		checkEmdashEncryptionWiring();
		if (
			changedFiles().some((file) =>
				/^(apps\/cms(?:-runtime)?|packages\/emdash-[^/]+)\/package\.json$/.test(
					file,
				),
			)
		) {
			await run("Check Emdash release compatibility", [
				"bun",
				"run",
				"cms:emdash-release:validate",
			]);
		}
		await run("Refresh CMS template snapshot", [
			"bun",
			"run",
			"--cwd",
			"apps/cms",
			"snapshot:template",
		]);
		if (changedFiles().includes("bun.lock")) {
			await run("Refresh Worker types", ["bun", "run", "types:generate"]);
		}
		report.changedFiles = changedFiles();
		// A shared lockfile/catalog update can affect consumers whose manifests
		// did not change. Ask the same gate runner to check those workspaces too.
		const scope = new Set(report.changedFiles);
		if (scope.has("bun.lock") || !scope.size) {
			const manifests = spawnSync(
				"git",
				[
					"ls-files",
					"-z",
					"package.json",
					":(glob)apps/*/package.json",
					":(glob)packages/*/package.json",
				],
				{ cwd: root, env: detachedGitEnv(), encoding: "utf8" },
			);
			if (manifests.status !== 0)
				throw new Error("Could not enumerate dependency consumers.");
			for (const file of manifests.stdout.split("\0").filter(Boolean))
				scope.add(file);
		}
		if (scope.size) {
			await run("Validate with pre-push gates", [
				"bun",
				"scripts/ci/preflight-gates.mjs",
				"--files",
				...scope,
			]);
		}
	} else if (!check) {
		const workflowChanges = changedFiles().filter((file) =>
			file.startsWith(".github/"),
		);
		if (workflowChanges.length)
			await run("Validate with pre-push gates", [
				"bun",
				"scripts/ci/preflight-gates.mjs",
				"--files",
				...workflowChanges,
			]);
		else
			console.log(
				"bump: no dependency changes; nothing to install or validate.",
			);
	}
	report.changedFiles = changedFiles();
	report.status = "passed";
	const changed = report.changedFiles.filter(
		(file) => !preExistingSet.has(file),
	);
	if (!check)
		console.log(
			changed.length
				? `bump: changed ${changed.join(", ")}. Review with git diff, then commit.`
				: report.changedFiles.length
					? `bump: no new changes; validated ${report.changedFiles.length} changed file(s) already in the checkout.`
					: "bump: nothing changed.",
		);
	console.log(
		`bump: ${check ? "check complete" : "complete"}. Result: ${reportPath}`,
	);
} catch (error) {
	report.status = "failed";
	report.error = error instanceof Error ? error.message : String(error);
	console.error(`bump: ${report.error}`);
	console.error(
		"Changes are retained. Fix the reported failure, then run bun run bump:verify.",
	);
	process.exitCode = 1;
} finally {
	report.changedFiles = changedFiles();
	report.newlyChangedFiles = report.changedFiles.filter(
		(file) => !preExistingSet.has(file),
	);
	saveReport();
}
