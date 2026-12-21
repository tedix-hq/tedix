import type { Finding, ResolvedWranglerConfig } from "./lint-wrangler-parity";

/**
 * Production is the only deploy target. A staging environment sharing its
 * D1/R2/queue bindings can double-run scheduled work against live data.
 */
export function checkNoStagingEnvironment(
	file: string,
	definedEnvironments: readonly string[] | undefined,
	findings: Finding[],
): void {
	if (!definedEnvironments?.includes("staging")) return;
	findings.push({
		severity: "error",
		file,
		message:
			`env "staging" is declared, but the staging deploy lane is retired. ` +
			`A staging env sharing production D1/R2/queue bindings can double-run scheduled work against live data. ` +
			`Fix in ${file}: remove the "staging" env. Production is the only deploy target.`,
	});
}

/**
 * The staging hazard is not the word "staging" — it is a side environment
 * that shares the production bindings while carrying either scheduled work
 * (crons double-run against live data) or the production script name (a
 * deploy of the env silently overwrites the live Worker). apps/cms-runtime
 * shipped exactly that shape as env "development" and the keyword check
 * above could not see it, so side envs are checked structurally too.
 */
export function checkSideEnvironmentDeployHazards(
	file: string,
	envName: string,
	topLevel: ResolvedWranglerConfig,
	envConfig: ResolvedWranglerConfig,
	findings: Finding[],
): void {
	if (envName === "production") return;
	const crons = envConfig.triggers?.crons ?? [];
	if (crons.length > 0) {
		findings.push({
			severity: "error",
			file,
			message:
				`env "${envName}" declares crons (${JSON.stringify(crons)}). Side environments share the ` +
				`production D1/R2/queue bindings, so deploying this env would double-run scheduled work ` +
				`against live data — the exact hazard that retired the staging lane. Fix in ${file}: ` +
				`remove "triggers" from env "${envName}"; local dev can invoke /__scheduled manually.`,
		});
	}
	// Wrangler derives "<top>-<env>" when an env declares no name, so a
	// resolved name equal to the top level can only be an explicit collision.
	if (envConfig.name !== undefined && envConfig.name === topLevel.name) {
		findings.push({
			severity: "error",
			file,
			message:
				`env "${envName}" resolves to script name "${envConfig.name}", identical to the top-level script name. ` +
				`Deploying this env would overwrite the production Worker in place. Fix in ${file}: ` +
				`remove "name" from env "${envName}" so wrangler derives a suffixed script name.`,
		});
	}
}

/**
 * A bare (global) `fetch(` whose first argument does not start with a string
 * literal. `.fetch(` member calls (service bindings, injected fetchers) are
 * excluded via the lookbehind; `globalThis.fetch(` counts as bare. Template
 * literals count as non-literal — in this codebase a backtick URL virtually
 * always interpolates. Textual heuristic, deliberately: it only feeds a
 * warning that asks "who chose this URL?", not a merge-blocking error.
 */
const BARE_DYNAMIC_FETCH_RE = /(?<![.\w$])(?:globalThis\.)?fetch\(\s*(?!["'])/;

/** Does this source text contain a bare `fetch(` on a non-literal URL? */
export function sourceHasBareDynamicFetch(source: string): boolean {
	const executableSource = source
		.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
		.replace(
			/(^|[^:])\/\/[^\n]*/g,
			(comment, prefix: string) =>
				prefix + " ".repeat(comment.length - prefix.length),
		);
	const withoutHandlerDeclarations = executableSource
		.replace(/\b(?:async\s+)?fetch\s*\([^)]*\)\s*(?::\s*[^={]+)?\s*\{/g, "")
		.replace(/\bfetch\s*\([^)]*\)\s*:\s*[^;{]+;/g, "");
	return BARE_DYNAMIC_FETCH_RE.test(withoutHandlerDeclarations);
}
