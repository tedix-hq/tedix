/**
 * Structural view of the parts of wrangler's resolved `Config` this lint
 * reads, including dynamically named binding sections.
 */
export interface ResolvedWranglerConfig {
	[key: string]: unknown;
	name?: string;
	main?: string;
	compatibility_date?: string;
	compatibility_flags?: string[];
	routes?: unknown[];
	triggers?: { crons?: string[] };
	vars?: Record<string, unknown>;
	definedEnvironments?: string[];
	migrations?: Array<{
		tag?: string;
		new_classes?: string[];
		new_sqlite_classes?: string[];
	}>;
}

export interface Finding {
	severity: "error" | "warning";
	file: string;
	message: string;
}

export interface NamedEnvironmentConfig {
	envName: string;
	config: ResolvedWranglerConfig;
}

/** Every array-valued binding family accepted by the repo's config baseline. */
const BINDING_ARRAY_FAMILIES: Record<string, string> = {
	ai_search_namespaces: "ai_search",
	analytics_engine_datasets: "analytics_engine",
	artifacts: "artifacts",
	d1_databases: "d1",
	flagship: "flagship",
	kv_namespaces: "kv_namespace",
	r2_buckets: "r2_bucket",
	ratelimits: "ratelimit",
	send_email: "send_email",
	services: "service",
	worker_loaders: "worker_loader",
	workflows: "workflow",
};

/** Every object-valued singleton binding accepted by the config baseline. */
const BINDING_OBJECT_FAMILIES: Record<string, string> = {
	ai: "ai",
	browser: "browser",
	images: "images",
	version_metadata: "version_metadata",
};

const BINDING_PARITY_SEVERITY: Finding["severity"] = "error";

interface BindingParityException {
	file: string;
	envName: string;
	family: string;
	reason: string;
}

/** Narrow, reviewed differences between named deployment environments. */
export const BINDING_PARITY_EXCEPTIONS: readonly BindingParityException[] = [
	{
		file: "apps/tedi/cloudflare.config.ts",
		envName: "development",
		family: "artifacts",
		reason: "Artifacts has no local simulation",
	},
	{
		file: "apps/cms/cloudflare.config.ts",
		envName: "development",
		family: "artifacts",
		reason: "Artifacts has no local simulation",
	},
	{
		file: "apps/cms/cloudflare.config.ts",
		envName: "development",
		family: "service",
		reason: "isolated `bun dev` runs without apps/api or the CMS runtime",
	},
	{
		file: "apps/docs/cloudflare.config.ts",
		envName: "development",
		family: "artifacts",
		reason: "Artifacts has no local simulation",
	},
	{
		file: "apps/docs/cloudflare.config.ts",
		envName: "development",
		family: "ai_search",
		reason: "AI Search has no local simulation",
	},
	{
		file: "apps/cms-runtime/cloudflare.config.ts",
		envName: "development",
		family: "ai_search",
		reason: "AI Search namespaces have no local simulation",
	},
	{
		file: "apps/cms-runtime/cloudflare.config.ts",
		envName: "development",
		family: "service",
		reason: "isolated `bun dev` runs without apps/api or the session broker",
	},
	{
		file: "apps/cms-runtime/cloudflare.config.ts",
		envName: "development",
		family: "cron",
		reason:
			"remote development shares production D1/R2 bindings; a cron there would double-run scheduled work against live tenant bundles",
	},
	{
		file: "apps/skill-runtime/cloudflare.config.ts",
		envName: "development",
		family: "cron",
		reason:
			"remote development shares production D1; a development cron would run a second skill-run reconciler against live runs",
	},
	{
		file: "apps/core-copy/cloudflare.config.ts",
		envName: "development",
		family: "cron",
		reason:
			"a development cron would run a second copy walker against the live D1 source",
	},
];

function bindingFamilyCounts(
	config: ResolvedWranglerConfig,
): Map<string, number> {
	const counts = new Map<string, number>();
	for (const [key, family] of Object.entries(BINDING_ARRAY_FAMILIES)) {
		const value = config[key];
		counts.set(family, Array.isArray(value) ? value.length : 0);
	}
	for (const [key, family] of Object.entries(BINDING_OBJECT_FAMILIES)) {
		const value = config[key];
		counts.set(
			family,
			typeof value === "object" && value !== null && !Array.isArray(value)
				? 1
				: 0,
		);
	}
	const durableObjects = config.durable_objects;
	const durableObjectBindings =
		typeof durableObjects === "object" && durableObjects !== null
			? (durableObjects as { bindings?: unknown }).bindings
			: undefined;
	counts.set(
		"durable_object",
		Array.isArray(durableObjectBindings) ? durableObjectBindings.length : 0,
	);
	const queues = config.queues;
	const queueConfig =
		typeof queues === "object" && queues !== null
			? (queues as { producers?: unknown; consumers?: unknown })
			: undefined;
	counts.set(
		"queue_producer",
		Array.isArray(queueConfig?.producers) ? queueConfig.producers.length : 0,
	);
	counts.set(
		"queue_consumer",
		Array.isArray(queueConfig?.consumers) ? queueConfig.consumers.length : 0,
	);
	const assets = config.assets;
	counts.set(
		"assets",
		typeof assets === "object" && assets !== null && !Array.isArray(assets)
			? 1
			: 0,
	);
	// Cron triggers are not bindings, but they share the same non-merge hazard
	// and an explicit empty array has deploy-time reconciliation semantics.
	counts.set("cron", config.triggers?.crons?.length ?? 0);
	return counts;
}

function isBindingParityException(
	file: string,
	envName: string,
	family: string,
): boolean {
	return BINDING_PARITY_EXCEPTIONS.some(
		(exception) =>
			exception.file === file &&
			exception.envName === envName &&
			exception.family === family,
	);
}

/**
 * Detect a binding family that one named deploy environment has fewer of than
 * another. Only named environments are compared: the top-level scope is local
 * development in this repo and intentionally has a different binding shape.
 */
export function checkNamedEnvironmentBindingParity(
	file: string,
	environments: readonly NamedEnvironmentConfig[],
	findings: Finding[],
	severity: Finding["severity"] = BINDING_PARITY_SEVERITY,
): void {
	if (environments.length < 2) return;

	const countsByEnvironment = environments.map(({ envName, config }) => ({
		envName,
		counts: bindingFamilyCounts(config),
	}));
	const families = new Set(
		countsByEnvironment.flatMap(({ counts }) => [...counts.keys()]),
	);

	for (const family of [...families].sort()) {
		const maximum = Math.max(
			...countsByEnvironment.map(({ counts }) => counts.get(family) ?? 0),
		);
		if (maximum === 0) continue;

		const referenceEnvironments = countsByEnvironment
			.filter(({ counts }) => (counts.get(family) ?? 0) === maximum)
			.map(({ envName }) => envName)
			.join('", "');
		for (const { envName, counts } of countsByEnvironment) {
			const actual = counts.get(family) ?? 0;
			if (actual >= maximum) continue;
			if (isBindingParityException(file, envName, family)) continue;
			findings.push({
				severity,
				file,
				message:
					`env "${envName}" declares ${actual} ${family} binding(s), fewer than env "${referenceEnvironments}" (${maximum}). ` +
					`Wrangler does not inherit bindings into named environments, so this silently removes the binding from that deployment. ` +
					`Fix in ${file}: repeat the missing ${family} binding(s) in env "${envName}", or add a narrowly documented entry to BINDING_PARITY_EXCEPTIONS when the difference is intentional.`,
			});
		}
	}
}
