#!/usr/bin/env bun

/**
 * Wrangler config lint over every `apps/<app>/wrangler.jsonc` and every cf-CLI
 * `apps/<app>/cloudflare.config.ts` (converted to the wrangler shape `cf deploy`
 * uploads; see lintCfConfigModule for the rules that differ): compatibility_date
 * floor, env blocks that shrink replaced arrays, no secret-shaped literal `vars`,
 * SQLite-only DO migrations, crons need a `scheduled` handler (use `"crons": []`
 * to remove them), `@tedix/ssrf-guard` importers need `global_fetch_strictly_public`
 * in every env, and binding parity across envs. `--strict` exits 1 on errors.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";
import {
	checkNoStagingEnvironment,
	checkSideEnvironmentDeployHazards,
	sourceHasBareDynamicFetch,
} from "./lint-wrangler-hazards";
import {
	checkNamedEnvironmentBindingParity,
	type Finding,
	type NamedEnvironmentConfig,
	type ResolvedWranglerConfig,
} from "./lint-wrangler-parity";

/**
 * Minimum `compatibility_date` allowed anywhere in the repo. Raise it only by
 * rolling every app forward, never below the current floor.
 */
const COMPAT_DATE_FLOOR = "2026-05-14";

const SECRET_NAME_PATTERN = /TOKEN|SECRET|KEY|PASSWORD/;

/** Arrays that wrangler env blocks replace (never merge) from the top level. */
const REPLACED_ARRAY_KEYS = ["compatibility_flags", "routes"] as const;

/**
 * Compatibility flag required on any Worker that fetches a URL a remote party
 * chose. With it, global `fetch()` routes as if from the public Internet;
 * without it, a fetch at one of our own zones is handed straight to the zone's
 * origin, bypassing every Worker route and Cloudflare security setting on the
 * way.
 */
const STRICTLY_PUBLIC_FLAG = "global_fetch_strictly_public";

/** Importing this package is a Worker declaring it fetches untrusted URLs. */
const SSRF_GUARD_SPECIFIER = "@tedix/ssrf-guard";

const SSRF_GUARD_IMPORT_RE = /["']@tedix\/ssrf-guard["']/;

const SOURCE_FILE_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

const TEST_FILE_RE = /\.(?:test|spec)\.|(?:^|\/)__tests__\//;

/** Declaration files carry type signatures (e.g. `fetch(input: ...)`), not code. */
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/;

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function readResolvedConfig(
	configPath: string,
	env?: string,
): ResolvedWranglerConfig {
	return {
		...unstable_readConfig({ config: configPath, env }, { hideWarnings: true }),
	};
}

function entryKey(entry: unknown): string {
	return typeof entry === "string" ? entry : JSON.stringify(entry);
}

function checkCompatDate(
	file: string,
	config: ResolvedWranglerConfig,
	findings: Finding[],
): void {
	const date = config.compatibility_date;
	if (!date) {
		findings.push({
			severity: "error",
			file,
			message:
				`missing "compatibility_date". Fix: add at the top level of ${file}:\n` +
				`    "compatibility_date": "${COMPAT_DATE_FLOOR}"`,
		});
		return;
	}
	if (date < COMPAT_DATE_FLOOR) {
		findings.push({
			severity: "error",
			file,
			message:
				`"compatibility_date": "${date}" is below the repo floor ${COMPAT_DATE_FLOOR}. Fix in ${file}:\n` +
				`    "compatibility_date": "${COMPAT_DATE_FLOOR}"`,
		});
	}
}

function checkEnvArrayReplacement(
	file: string,
	topLevel: ResolvedWranglerConfig,
	envName: string,
	envConfig: ResolvedWranglerConfig,
	findings: Finding[],
): void {
	for (const key of REPLACED_ARRAY_KEYS) {
		const topArray = topLevel[key] ?? [];
		const envArray = envConfig[key] ?? [];
		if (topArray.length === 0 || envArray.length >= topArray.length) continue;
		const envKeys = new Set(envArray.map(entryKey));
		const dropped = topArray.filter((entry) => !envKeys.has(entryKey(entry)));
		if (dropped.length === 0) continue;
		const droppedList = dropped.map(entryKey).join(", ");
		findings.push({
			severity: "warning",
			file,
			message:
				`env "${envName}" redefines "${key}" with fewer entries than the top level; wrangler env blocks REPLACE top-level arrays, so these entries are silently dropped in that env: ${droppedList}. ` +
				`Fix in ${file}: repeat the full array inside the env block:\n` +
				`    "env": { "${envName}": { "${key}": ${JSON.stringify(topArray)} } }\n` +
				`  (or remove "${key}" from the env block entirely to inherit the top level).`,
		});
	}
}

function checkSecretVars(
	file: string,
	scope: string,
	config: ResolvedWranglerConfig,
	seen: Set<string>,
	findings: Finding[],
): void {
	for (const [name, value] of Object.entries(config.vars ?? {})) {
		if (!SECRET_NAME_PATTERN.test(name)) continue;
		const isNonEmptyLiteral =
			typeof value === "string"
				? value.trim() !== ""
				: value !== undefined && value !== null;
		if (!isNonEmptyLiteral) continue;
		const dedupeKey = `${name}\0${JSON.stringify(value)}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		findings.push({
			severity: "error",
			file,
			message:
				`${scope} "vars" declares secret-shaped name "${name}" with a non-empty literal value. Secrets belong in the app's .env.example secret manifest (provider references), never in wrangler.jsonc. ` +
				`Fix in ${file}: delete the "${name}" entry from "vars" and declare it as a required secret in the same scope:\n` +
				`    "secrets": { "required": ["${name}"] }\n` +
				`  then add the provider reference to the app's .env.example and run: bunx wrangler types --env-interface CloudflareEnv`,
		});
	}
}

function checkSqliteOnlyMigrations(
	file: string,
	scope: string,
	config: ResolvedWranglerConfig,
	seen: Set<string>,
	findings: Finding[],
): void {
	for (const migration of config.migrations ?? []) {
		const kvClasses = migration.new_classes ?? [];
		if (kvClasses.length === 0) continue;
		const tag = migration.tag ?? "(untagged)";
		const dedupeKey = `${tag} ${kvClasses.join(",")}`;
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		findings.push({
			severity: "error",
			file,
			message:
				`${scope} migration "${tag}" creates KV-backed Durable Object class(es) via "new_classes": ${kvClasses.join(", ")}. ` +
				`Cloudflare no longer provisions KV-backed DO namespaces on accounts without existing ones, so this deploy fails at upload time. ` +
				`Fix in ${file}: use "new_sqlite_classes" instead:\n` +
				`    { "tag": "${tag}", "new_sqlite_classes": ${JSON.stringify(kvClasses)} }\n` +
				`  (only safe for classes never deployed with the KV backend; a deployed class's storage backend cannot be changed by editing the migration).`,
		});
	}
}

/**
 * Error when cron triggers are declared but the entrypoint has no `scheduled`
 * handler. Deliberately conservative: it fires only when the entry source never
 * mentions `scheduled` AT ALL, so a handler that is imported, re-exported, or
 * delegated still counts. That trades false negatives (a file mentioning
 * `scheduled` only in a comment) for zero false positives — the check must
 * never block a deploy on a Worker that is in fact wired correctly.
 */
function checkCronHandler(
	file: string,
	configDir: string,
	scope: string,
	config: ResolvedWranglerConfig,
	seen: Set<string>,
	findings: Finding[],
): void {
	const crons = config.triggers?.crons ?? [];
	if (crons.length === 0) return;

	const main = config.main;
	if (!main) return; // no entrypoint to inspect (e.g. an assets-only Worker)
	const entryPath = isAbsolute(main) ? main : join(configDir, main);
	if (seen.has(entryPath)) return;
	seen.add(entryPath);
	if (!existsSync(entryPath)) return; // a missing entry is wrangler's error to raise

	if (/\bscheduled\b/.test(readFileSync(entryPath, "utf8"))) return;

	const entryRel = relative(REPO_ROOT, entryPath);
	findings.push({
		severity: "error",
		file,
		message:
			`${scope} declares "triggers.crons" (${crons.join(", ")}) but the entrypoint ${entryRel} never mentions "scheduled". ` +
			`Wrangler deploys the triggers anyway, so every tick fails at runtime with "Handler does not export a scheduled() function" — billed, retried, and visible only in the account error stream. ` +
			`Fix EITHER by exporting a handler from ${entryRel}:\n` +
			`    export default { fetch: app.fetch, async scheduled(event, env, ctx) { /* ... */ } }\n` +
			`  OR, if the schedule is owned elsewhere (e.g. the tedi runtime DO's Agents-SDK scheduler), delete "triggers" from ${file}.`,
	});
}

export interface SsrfSourceScan {
	/** First non-test source file importing `@tedix/ssrf-guard`, or null. */
	guardImporter: string | null;
	/** First non-test source file with a bare non-literal `fetch(`, or null. */
	dynamicFetchFile: string | null;
}

/**
 * One walk over a Worker's deployed local module graph feeding both halves of
 * the SSRF rule: the
 * first non-test file that imports `@tedix/ssrf-guard`, and the first with a
 * bare `fetch(` on a non-literal URL. Matches the quoted guard specifier
 * anywhere in the file rather than parsing import syntax, so `import`,
 * `import type`, `export ... from`, and dynamic `import()` all count — the
 * question is only whether this Worker's bundle reaches the guard, not how.
 */
function scanSsrfSources(entryPath: string | null): SsrfSourceScan {
	const scan: SsrfSourceScan = { guardImporter: null, dynamicFetchFile: null };
	const visited = new Set<string>();
	const resolveLocalImport = (
		from: string,
		specifier: string,
	): string | null => {
		if (!specifier.startsWith(".")) return null;
		const base = join(dirname(from), specifier);
		const candidates = [
			base,
			base.replace(/\.js$/, ".ts"),
			`${base}.ts`,
			`${base}.tsx`,
			join(base, "index.ts"),
			join(base, "index.tsx"),
		];
		return candidates.find((candidate) => existsSync(candidate)) ?? null;
	};
	const walk = (path: string): void => {
		if (scan.guardImporter && scan.dynamicFetchFile) return;
		if (visited.has(path) || TEST_FILE_RE.test(path)) return;
		visited.add(path);
		if (!SOURCE_FILE_RE.test(path) || DECLARATION_FILE_RE.test(path)) return;
		const source = readFileSync(path, "utf8");
		if (!scan.guardImporter && SSRF_GUARD_IMPORT_RE.test(source)) {
			scan.guardImporter = path;
		}
		if (!scan.dynamicFetchFile && sourceHasBareDynamicFetch(source)) {
			scan.dynamicFetchFile = path;
		}
		const specifiers = [
			...source.matchAll(
				/\b(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s*["']([^"']+)["']/g,
			),
			...source.matchAll(/\bimport\s*["']([^"']+)["']/g),
			...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g),
		];
		for (const match of specifiers) {
			const target = match[1] ? resolveLocalImport(path, match[1]) : null;
			if (target) walk(target);
		}
	};
	if (entryPath && existsSync(entryPath)) walk(entryPath);
	return scan;
}

/**
 * Require `global_fetch_strictly_public` on every Worker that imports the SSRF
 * guard. Runs against each RESOLVED scope (top level and every named env), so
 * an env block that inherits the top-level array passes while one that
 * redefines `compatibility_flags` without the flag fails — which is the whole
 * trap, since wrangler replaces that array instead of merging it.
 */
function checkStrictlyPublicFetch(
	file: string,
	scope: string,
	guardImporter: string | null,
	config: ResolvedWranglerConfig,
	findings: Finding[],
): void {
	if (!guardImporter) return;
	const flags = config.compatibility_flags ?? [];
	if (flags.includes(STRICTLY_PUBLIC_FLAG)) return;
	findings.push({
		severity: "error",
		file,
		message:
			`${scope} imports ${SSRF_GUARD_SPECIFIER} (${relative(REPO_ROOT, guardImporter)}) but omits the "${STRICTLY_PUBLIC_FLAG}" compatibility flag. ` +
			`That import means a remote party chooses a URL this Worker fetches, and the guard is only a pre-DNS hostname check — it cannot see a public hostname that resolves or rebinds to a private address, and it does not stop a fetch at one of our own zones from bypassing every Worker route and Cloudflare security setting straight to the origin. ` +
			`Fix in ${file}: add the flag to the top-level array AND to every "env" block that redefines it (env blocks REPLACE this array, they do not merge):\n` +
			`    "compatibility_flags": ${JSON.stringify([...flags, STRICTLY_PUBLIC_FLAG])}`,
	});
}

/**
 * The other half of rule 7: NOT importing the guard is not the escape hatch.
 * When a Worker's source contains a bare `fetch(` on a non-literal URL and it
 * neither imports `@tedix/ssrf-guard` nor carries the
 * `global_fetch_strictly_public` flag in this resolved scope, warn. Workers
 * that do import the guard are covered by the error-severity check above.
 * Warning-level because the textual pattern cannot tell a remote-chosen URL
 * from a computed-but-self-owned one; do NOT downgrade the importer check to
 * match.
 */
export function checkDynamicFetchContainment(
	file: string,
	scope: string,
	scan: SsrfSourceScan,
	config: ResolvedWranglerConfig,
	findings: Finding[],
): void {
	if (scan.guardImporter) return; // error-severity rule 7 owns this Worker
	if (!scan.dynamicFetchFile) return;
	const flags = config.compatibility_flags ?? [];
	if (flags.includes(STRICTLY_PUBLIC_FLAG)) return;
	findings.push({
		severity: "warning",
		file,
		message:
			`${scope} has a bare fetch() on a non-literal URL (${relative(REPO_ROOT, scan.dynamicFetchFile)}) but neither imports ${SSRF_GUARD_SPECIFIER} nor carries the "${STRICTLY_PUBLIC_FLAG}" compatibility flag. ` +
			`A computed URL reaching the global fetch is how a remote-chosen target slips out unvalidated, and skipping the guard import must not exempt a Worker from the containment flag. ` +
			`Fix in ${file}: route remote-chosen URLs through guardedFetch/validateUrl from ${SSRF_GUARD_SPECIFIER} AND add the flag (to the top-level array and every "env" block that redefines it):\n` +
			`    "compatibility_flags": ${JSON.stringify([...flags, STRICTLY_PUBLIC_FLAG])}\n` +
			`  If every computed URL here is provably self-owned (own zones, service bindings), adding the flag alone is acceptable.`,
	});
}

function lintConfig(
	configPath: string,
	findings: Finding[],
): ResolvedWranglerConfig | null {
	const file = relative(REPO_ROOT, configPath);
	let topLevel: ResolvedWranglerConfig;
	try {
		topLevel = readResolvedConfig(configPath);
	} catch (error) {
		findings.push({
			severity: "error",
			file,
			message: `wrangler failed to parse this config: ${error instanceof Error ? error.message : String(error)}`,
		});
		return null;
	}

	checkCompatDate(file, topLevel, findings);

	const secretSeen = new Set<string>();
	checkSecretVars(file, "top-level", topLevel, secretSeen, findings);

	const migrationSeen = new Set<string>();
	checkSqliteOnlyMigrations(
		file,
		"top-level",
		topLevel,
		migrationSeen,
		findings,
	);

	const configDir = dirname(configPath);
	const cronSeen = new Set<string>();
	checkCronHandler(file, configDir, "top-level", topLevel, cronSeen, findings);

	const main = topLevel.main;
	const entryPath = main
		? isAbsolute(main)
			? main
			: join(configDir, main)
		: null;
	const ssrfScan = scanSsrfSources(entryPath);
	checkStrictlyPublicFetch(
		file,
		"top-level",
		ssrfScan.guardImporter,
		topLevel,
		findings,
	);
	checkDynamicFetchContainment(file, "top-level", ssrfScan, topLevel, findings);
	checkNoStagingEnvironment(file, topLevel.definedEnvironments, findings);

	const namedEnvironmentConfigs: NamedEnvironmentConfig[] = [];

	for (const envName of topLevel.definedEnvironments ?? []) {
		let envConfig: ResolvedWranglerConfig;
		try {
			envConfig = readResolvedConfig(configPath, envName);
		} catch (error) {
			findings.push({
				severity: "error",
				file,
				message: `wrangler failed to resolve env "${envName}": ${error instanceof Error ? error.message : String(error)}`,
			});
			continue;
		}
		namedEnvironmentConfigs.push({ envName, config: envConfig });
		checkSideEnvironmentDeployHazards(
			file,
			envName,
			topLevel,
			envConfig,
			findings,
		);
		checkEnvArrayReplacement(file, topLevel, envName, envConfig, findings);
		checkSecretVars(file, `env "${envName}"`, envConfig, secretSeen, findings);
		checkSqliteOnlyMigrations(
			file,
			`env "${envName}"`,
			envConfig,
			migrationSeen,
			findings,
		);
		checkCronHandler(
			file,
			configDir,
			`env "${envName}"`,
			envConfig,
			cronSeen,
			findings,
		);
		checkStrictlyPublicFetch(
			file,
			`env "${envName}"`,
			ssrfScan.guardImporter,
			envConfig,
			findings,
		);
		checkDynamicFetchContainment(
			file,
			`env "${envName}"`,
			ssrfScan,
			envConfig,
			findings,
		);
	}

	checkNamedEnvironmentBindingParity(file, namedEnvironmentConfigs, findings);

	return topLevel;
}

// ---- cf-CLI apps (`cloudflare.config.ts`) ------------------------------------

/**
 * Modes a `cloudflare.config.ts` is evaluated in. `production` is the only
 * deploy target (`cf deploy --mode production` in every `deploy:production`
 * script). `development` is what `vite dev` passes and — because every config
 * here treats "not production" as development — also what a bare `cf deploy`
 * (mode `undefined`) would ship, so it is linted like a side environment.
 * `test` is deliberately excluded: it strips remote-only bindings (service
 * bindings, secrets) for vitest by design, so parity against it is noise.
 */
const CF_CONFIG_MODES = ["development", "production"] as const;

/** The subset of `@cloudflare/config` this lint calls. */
interface CloudflareConfigApi {
	resolveAndParseConfig(
		input: unknown,
		ctx: { mode: string | undefined; isPreview: boolean },
	): Promise<
		{ success: true; data: unknown } | { success: false; error: unknown }
	>;
	convertToWranglerConfig(parsed: unknown): unknown;
}

let cloudflareConfigApi: Promise<CloudflareConfigApi> | undefined;

/**
 * Load `@cloudflare/config` from the installed `cf` CLI's own dependency
 * graph, so the wrangler-shaped config this lint checks is produced by the
 * exact converter `cf deploy` uses — not a hand-written mapping that drifts
 * when cf adds a binding type. It is imported rather than called through its
 * `loadAndParseConfig`, which refuses to run under Bun; Bun imports the
 * TypeScript config module natively.
 */
function loadCloudflareConfigApi(): Promise<CloudflareConfigApi> {
	cloudflareConfigApi ??= (async () => {
		const cfPackage = Bun.resolveSync("cf/package.json", REPO_ROOT);
		const specifier = Bun.resolveSync("@cloudflare/config", cfPackage);
		return (await import(specifier)) as CloudflareConfigApi;
	})();
	return cloudflareConfigApi;
}

/**
 * Appended to every finding on a cf app: the rule messages speak wrangler
 * field names because that is the shape `cf deploy` converts the config to.
 */
const CF_FIELD_NOTE =
	" (cloudflare.config.ts spelling: compatibility_date → compatibilityDate, compatibility_flags → compatibilityFlags, " +
	'vars → bindings.text(), secrets.required → bindings.secret(), new_sqlite_classes → exports.durableObject({ storage: "sqlite" }), ' +
	"env blocks → the config function's `mode` branches.)";

/**
 * Resolve one mode of a `cloudflare.config.ts` default export to the wrangler
 * config `cf deploy` would upload. Returns null when the config declares no
 * Worker (e.g. a container-only config).
 */
export async function resolveCfConfigMode(
	configInput: unknown,
	mode: string,
): Promise<ResolvedWranglerConfig | null> {
	const api = await loadCloudflareConfigApi();
	const parsed = await api.resolveAndParseConfig(configInput, {
		mode,
		isPreview: false,
	});
	if (!parsed.success) {
		throw new Error(
			`@cloudflare/config rejected mode "${mode}": ${String(parsed.error)}`,
		);
	}
	const worker = (parsed.data as { worker?: unknown }).worker;
	if (worker === undefined || worker === null) return null;
	return api.convertToWranglerConfig(parsed.data) as ResolvedWranglerConfig;
}

/**
 * Lint a cf-CLI app. Every mode is converted to the wrangler shape and fed to
 * the same rules as `wrangler.jsonc` apps, with these deliberate differences:
 *
 * - Env array replacement (`checkEnvArrayReplacement`) does not apply: a cf
 *   config has no env blocks inheriting from a top level — each mode is the
 *   full output of the config function, so nothing is silently replaced.
 * - `checkNoStagingEnvironment` does not apply: a cf config has no declared
 *   env list to read. The deploy mode is fixed to `production` by the app's
 *   `deploy:production` script, and `development` is covered below.
 * - `development` is checked as a side environment against `production`
 *   (script-name collision, crons), because a bare `cf deploy` ships it.
 * - Binding parity compares `development` with `production`; `test` is
 *   excluded (see CF_CONFIG_MODES).
 */
export async function lintCfConfigModule(
	file: string,
	configDir: string,
	configInput: unknown,
	findings: Finding[],
): Promise<Map<string, ResolvedWranglerConfig>> {
	const cfFindings: Finding[] = [];
	const resolved = new Map<string, ResolvedWranglerConfig>();
	for (const mode of CF_CONFIG_MODES) {
		try {
			const config = await resolveCfConfigMode(configInput, mode);
			if (config) resolved.set(mode, config);
		} catch (error) {
			cfFindings.push({
				severity: "error",
				file,
				message: `failed to evaluate mode "${mode}": ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}

	const secretSeen = new Set<string>();
	const migrationSeen = new Set<string>();
	const cronSeen = new Set<string>();
	const production = resolved.get("production");
	let ssrfScan: SsrfSourceScan | null = null;
	for (const [mode, config] of resolved) {
		const scope = `mode "${mode}"`;
		checkCompatDate(file, config, cfFindings);
		checkSecretVars(file, scope, config, secretSeen, cfFindings);
		checkSqliteOnlyMigrations(file, scope, config, migrationSeen, cfFindings);
		checkCronHandler(file, configDir, scope, config, cronSeen, cfFindings);
		const main = config.main;
		ssrfScan ??= scanSsrfSources(
			main ? (isAbsolute(main) ? main : join(configDir, main)) : null,
		);
		checkStrictlyPublicFetch(
			file,
			scope,
			ssrfScan.guardImporter,
			config,
			cfFindings,
		);
		checkDynamicFetchContainment(file, scope, ssrfScan, config, cfFindings);
		if (mode !== "production" && production) {
			checkSideEnvironmentDeployHazards(
				file,
				mode,
				production,
				config,
				cfFindings,
			);
		}
	}
	checkNamedEnvironmentBindingParity(
		file,
		[...resolved].map(([envName, config]) => ({ envName, config })),
		cfFindings,
	);

	// Mode-independent rules (compat date) fire once per mode; keep one.
	const seenMessages = new Set<string>();
	for (const finding of cfFindings) {
		if (seenMessages.has(finding.message)) continue;
		seenMessages.add(finding.message);
		findings.push({ ...finding, message: finding.message + CF_FIELD_NOTE });
	}
	return resolved;
}

async function lintCfConfig(
	configPath: string,
	findings: Finding[],
): Promise<void> {
	const file = relative(REPO_ROOT, configPath);
	let configInput: unknown;
	try {
		configInput = ((await import(configPath)) as { default?: unknown }).default;
	} catch (error) {
		findings.push({
			severity: "error",
			file,
			message: `failed to import this config: ${error instanceof Error ? error.message : String(error)}`,
		});
		return;
	}
	await lintCfConfigModule(file, dirname(configPath), configInput, findings);
}

async function main(): Promise<void> {
	const strict = process.argv.includes("--strict");
	const appsDir = join(REPO_ROOT, "apps");
	const apps = readdirSync(appsDir).sort();
	const configPaths = apps
		.map((app) => join(appsDir, app, "wrangler.jsonc"))
		.filter((path) => existsSync(path));
	const cfConfigPaths = apps
		.map((app) => join(appsDir, app, "cloudflare.config.ts"))
		.filter((path) => existsSync(path));

	const findings: Finding[] = [];
	for (const configPath of configPaths) {
		lintConfig(configPath, findings);
	}
	for (const configPath of cfConfigPaths) {
		await lintCfConfig(configPath, findings);
	}

	const errors = findings.filter(({ severity }) => severity === "error");
	const warnings = findings.filter(({ severity }) => severity === "warning");

	for (const finding of findings) {
		const label = finding.severity === "error" ? "ERROR" : "WARN";
		console.error(`[${label}] ${finding.file}: ${finding.message}`);
	}

	console.log(
		`wrangler config lint: ${configPaths.length} wrangler.jsonc + ${cfConfigPaths.length} cloudflare.config.ts configs checked, ${errors.length} error(s), ${warnings.length} warning(s)${strict ? " [strict]" : ""}`,
	);

	if (strict && errors.length > 0) {
		process.exit(1);
	}
	if (!strict && errors.length > 0) {
		console.log(
			"note: errors are non-fatal without --strict while pre-existing findings are burned down; CI should pass --strict once clean.",
		);
	}
}

if (import.meta.main) {
	await main();
}
