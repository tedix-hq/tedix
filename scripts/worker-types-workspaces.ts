import { type Dirent, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const WORKSPACE_GROUPS = ["apps", "packages"] as const;

// Only wrangler.jsonc workspaces are scanned. Apps with cloudflare.config.ts
// use `cf workers types` during their package type-check.
const UNGENERATED_WORKSPACES: ReadonlyMap<string, string> = new Map([
	["packages/db", "migrations-only wrangler config with no Worker entrypoint"],
]);

type WorkerTypesRecipe = {
	readonly wranglerArgs: readonly string[];
	readonly narrowEnvironmentLiteral: boolean;
};

// Keep `vars` typed as strings so changing a config value does not break types.
const CANONICAL_WRANGLER_ARGS = [
	"types",
	"--env-interface",
	"CloudflareEnv",
	"--strict-vars=false",
] as const;

export function postprocessWorkerTypes(
	recipe: WorkerTypesRecipe,
	generated: string,
): string {
	const narrowed = recipe.narrowEnvironmentLiteral
		? generated.replaceAll(
				"ENVIRONMENT: string;",
				'ENVIRONMENT: "development" | "production";',
			)
		: generated;
	// Strip trailing whitespace from workerd runtime types for stable output.
	// The character class includes carriage returns, matching trimEnd per line.
	return narrowed.replace(/[^\S\n]+$/gm, "");
}

/** Resolve the recipe for a `group/name` workspace path. */
export function resolveRecipe(workspace: string): WorkerTypesRecipe {
	return {
		wranglerArgs: [...CANONICAL_WRANGLER_ARGS],
		// Wrangler widens ENVIRONMENT because API declares it in both the base
		// and production config. The API runtime expects the two literal values.
		narrowEnvironmentLiteral: workspace === "apps/api",
	};
}

/** Every `group/name` under WORKSPACE_GROUPS that has a wrangler.jsonc. */
export function scanWorkspacesWithWranglerConfig(repoRoot: string): string[] {
	const found: string[] = [];
	for (const group of WORKSPACE_GROUPS) {
		const groupDir = join(repoRoot, group);
		let entries: Dirent[];
		try {
			entries = readdirSync(groupDir, { withFileTypes: true });
		} catch {
			continue; // group absent in this checkout
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (!existsSync(join(groupDir, entry.name, "wrangler.jsonc"))) continue;
			found.push(`${group}/${entry.name}`);
		}
	}
	return found.sort();
}

/**
 * Apply the ungenerated-workspace map and the optional CLI name filter.
 * A requested name may be given bare (`tedi-runtime`) or qualified (`apps/tedi-runtime`);
 * an unknown or explicitly ungenerated name is an error rather than an empty
 * run, because silently generating nothing is indistinguishable from success.
 */
export function selectWorkspaces(
	scanned: readonly string[],
	requested: readonly string[],
): string[] {
	const generatable = scanned.filter(
		(workspace) => !UNGENERATED_WORKSPACES.has(workspace),
	);
	if (requested.length === 0) return [...generatable];

	const selected: string[] = [];
	for (const name of requested) {
		const match = generatable.find(
			(workspace) => workspace === name || workspace.endsWith(`/${name}`),
		);
		if (match) {
			if (!selected.includes(match)) selected.push(match);
			continue;
		}
		const reason = [...UNGENERATED_WORKSPACES].find(
			([workspace]) => workspace === name || workspace.endsWith(`/${name}`),
		);
		throw new Error(
			reason
				? `${name}: no generated worker types (${reason[1]})`
				: `${name}: no workspace with a wrangler.jsonc`,
		);
	}
	return selected;
}
