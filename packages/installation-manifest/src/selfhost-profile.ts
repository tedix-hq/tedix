/**
 * Self-host profile.
 *
 * Reads the checked-in Worker configs of the core set for one environment and
 * says what each Worker binds under workerd. Nothing here edits a checked-in
 * config; every binding workerd cannot run is listed in the report so the
 * provider work that follows knows what is missing.
 */

import { CORE_APP_IDS, OVERLAY_PLACEHOLDER } from "./selfhost-core-defaults";
import type {
	Adjustment,
	DroppedBinding,
	Json,
	JsonObject,
	SelfhostBinding,
	SelfhostProfile,
	SelfhostProfileOptions,
	SelfhostQueueConsumer,
	SelfhostWorker,
	SelfhostWorkflow,
} from "./selfhost-profile-types";

/** Wrangler keys that hold bindings or values an environment does not inherit. */
const NON_INHERITABLE_KEYS = new Set([
	"ai",
	"ai_search_namespaces",
	"analytics_engine_datasets",
	"artifacts",
	"assets",
	"browser",
	"d1_databases",
	"define",
	"durable_objects",
	"hyperdrive",
	"images",
	"k2",
	"kv_namespaces",
	"oidc_tokens",
	"queues",
	"r2_buckets",
	"ratelimits",
	"send_email",
	"services",
	"vars",
	"version_metadata",
	"worker_loaders",
	"workflows",
]);

/** Cloudflare products workerd does not implement. */
const PROVIDER_KEYS: Record<string, string> = {
	ai: "AI",
	browser: "Browser",
	send_email: "Email",
	images: "Images",
	analytics_engine_datasets: "Analytics",
	ai_search_namespaces: "AI Search",
	k2: "Event streams",
	artifacts: "Artifacts",
};

/**
 * Provider bindings the EU providers Worker answers over a service binding.
 * The value is the entrypoint class it exports. Browser is not here: with no
 * EU-verified renderer it stays dropped and the feature reports itself unavailable.
 */
const EU_ADAPTER_ENTRYPOINTS: Record<string, string> = {
	ai: "Ai",
	send_email: "Email",
};

const PLATFORM_KEYS: Record<string, string> = {
	version_metadata: "Version metadata",
	oidc_tokens: "Worker identity token",
};

/** Settings workerd does not model. They change nothing the Worker's code can see. */
const IGNORED_SETTINGS = [
	"minify",
	"keep_names",
	"upload_source_maps",
	"logpush",
	"observability",
	"placement",
	"cache",
	"limits",
	"workers_dev",
	"preview_urls",
	"dev",
	"routes",
	"route",
];

/**
 * Vars that pin Durable Objects to a Cloudflare jurisdiction. workerd throws
 * on `jurisdiction()`, so they must be empty.
 */
const JURISDICTION_VARS = new Set([
	"DO_JURISDICTION",
	"WORKSPACE_JURISDICTION",
]);

const QUEUE_CONSUMER_KEYS = {
	max_batch_size: "maxBatchSize",
	max_batch_timeout: "maxBatchTimeout",
	max_retries: "maxRetries",
	max_concurrency: "maxConcurrency",
	retry_delay: "retryDelay",
} as const;

/** Workers the runtime adds beside the core set. */
const EU_PROVIDERS = "eu-providers";

function asObject(value: Json | undefined): JsonObject | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value
		: undefined;
}

function asArray(value: Json | undefined): JsonObject[] {
	return Array.isArray(value)
		? value.filter((entry): entry is JsonObject => !!asObject(entry))
		: [];
}

function asString(value: Json | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/**
 * Apply Wrangler's rule: bindings come only from the environment block. An
 * environment the config does not declare resolves to its top level, which is
 * what `wrangler dev` runs.
 */
export function resolveEnvironment(
	source: JsonObject,
	env: string,
): JsonObject {
	const block = asObject(asObject(source.env)?.[env]);
	const resolved: JsonObject = {};
	for (const [key, value] of Object.entries(source)) {
		if (key === "env" || key === "$schema") continue;
		if (block && NON_INHERITABLE_KEYS.has(key)) continue;
		resolved[key] = value;
	}
	if (block) {
		Object.assign(resolved, block);
		if (!("name" in block)) resolved.name = `${String(source.name)}-${env}`;
	}
	return resolved;
}

/** The name a service binding refers to, without the environment suffix. */
function baseName(name: string, env: string): string {
	return name.endsWith(`-${env}`) ? name.slice(0, -(env.length + 1)) : name;
}

/** Replay Wrangler migrations into the one set of SQLite classes a fresh install needs. */
function flattenMigrations(
	app: string,
	migrations: JsonObject[],
	exportedClasses: string[],
	adjustments: Adjustment[],
): string[] {
	const live: string[] = [];
	for (const migration of migrations) {
		for (const key of Object.keys(migration)) {
			if (
				![
					"tag",
					"new_sqlite_classes",
					"renamed_classes",
					"deleted_classes",
				].includes(key)
			)
				throw new Error(
					`${app}: migration ${String(migration.tag)} uses ${key}, which workerd cannot replay`,
				);
		}
		for (const name of (migration.new_sqlite_classes as string[] | undefined) ??
			[])
			if (!live.includes(name)) live.push(name);
		for (const rename of asArray(migration.renamed_classes)) {
			const index = live.indexOf(String(rename.from));
			if (index !== -1) live[index] = String(rename.to);
		}
		for (const name of (migration.deleted_classes as string[] | undefined) ??
			[]) {
			const index = live.indexOf(name);
			if (index !== -1) live.splice(index, 1);
		}
	}
	for (const name of exportedClasses) if (!live.includes(name)) live.push(name);
	if (migrations.length > 1)
		adjustments.push({
			app,
			change: `replayed ${migrations.length} migrations into one list of classes; a fresh self-host installation has no earlier state to migrate`,
		});
	return live;
}

export function buildSelfhostProfile(
	options: SelfhostProfileOptions,
): SelfhostProfile {
	const { env } = options;
	const prefix = options.prefix ?? "tedix";
	const supplied = options.vars ?? {};
	const droppedBindings: DroppedBinding[] = [];
	const adjustments: Adjustment[] = [];

	const resolved = options.apps.map((app) => ({
		app,
		source: resolveEnvironment(app.config, env),
	}));
	const workerNames = new Map<string, string>();
	for (const { app, source } of resolved)
		workerNames.set(baseName(String(source.name), env), `${prefix}-${app.id}`);
	const euProvidersName = `${prefix}-${EU_PROVIDERS}`;
	let euProvidersUsed = false;

	const workers = resolved.map(({ app, source }): SelfhostWorker => {
		const id = app.id;
		const self = `${prefix}-${id}`;
		const bindings: SelfhostBinding[] = [];
		const requiredSecrets = new Set<string>();
		const unsetVars: string[] = [];

		const adjust = (change: string) => adjustments.push({ app: id, change });
		const drop = (
			key: string,
			binding: string,
			category: string,
			reason: string,
			followUp: DroppedBinding["followUp"],
		) =>
			droppedBindings.push({
				app: id,
				key,
				binding,
				category,
				reason,
				followUp,
			});
		/** The core Worker a `script_name` or `service` means, if it is one. */
		const coreWorker = (name: string | undefined) =>
			name === undefined ? self : workerNames.get(baseName(name, env));

		const vars = asObject(source.vars) ?? {};
		const hyperdrives = asArray(source.hyperdrive);
		for (const [name, value] of Object.entries(vars)) {
			if (name === "CORE_STORE") continue;
			if (JURISDICTION_VARS.has(name)) {
				if (value !== "")
					adjust(`var ${name} emptied: workerd has no jurisdictions`);
				bindings.push({ name, type: "text", value: "" });
			} else if (name in supplied)
				bindings.push({ name, type: "text", value: supplied[name] ?? "" });
			else if (value === OVERLAY_PLACEHOLDER) unsetVars.push(name);
			else if (typeof value === "string")
				bindings.push({ name, type: "text", value });
			else bindings.push({ name, type: "json", value });
		}
		if (vars.CORE_STORE !== undefined || hyperdrives.length) {
			if (vars.CORE_STORE !== "postgres")
				adjust(
					`CORE_STORE set to postgres (was ${JSON.stringify(vars.CORE_STORE ?? null)})`,
				);
			bindings.push({ name: "CORE_STORE", type: "text", value: "postgres" });
		}

		const required = asObject(source.secrets)?.required;
		for (const name of (required as string[] | undefined) ?? []) {
			requiredSecrets.add(name);
			bindings.push({ name, type: "secret" });
		}

		for (const hyperdrive of hyperdrives) {
			const name = String(hyperdrive.binding);
			bindings.push({ name, type: "hyperdrive" });
			adjust(
				`Hyperdrive ${name} connects to the Postgres address the operator gives, without pooling or a query cache`,
			);
		}
		for (const database of asArray(source.d1_databases)) {
			const name = String(database.binding);
			// Sealed databases of Tedix Cloud's own history. A new installation
			// has none, and deletion refuses one that is not sealed.
			if (name.startsWith("DELETION_LOGS_DB_")) continue;
			bindings.push({
				name,
				type: "d1",
				database: String(database.database_id ?? name),
			});
		}
		for (const namespace of asArray(source.kv_namespaces))
			bindings.push({
				name: String(namespace.binding),
				type: "kv",
				namespace: String(namespace.id ?? namespace.binding),
			});
		for (const bucket of asArray(source.r2_buckets)) {
			const name = String(bucket.binding);
			bindings.push({
				name,
				type: "r2",
				bucket: String(bucket.bucket_name ?? name),
			});
			if (bucket.jurisdiction)
				adjust(
					`R2 ${name} jurisdiction ${String(bucket.jurisdiction)} not carried over; objects stay on the machine's disk`,
				);
		}

		const queues = asObject(source.queues);
		for (const producer of asArray(queues?.producers))
			bindings.push({
				name: String(producer.binding),
				type: "queue",
				queue: String(producer.queue),
			});
		const consumers = asArray(queues?.consumers).map((consumer) => {
			const out: SelfhostQueueConsumer = { queue: String(consumer.queue) };
			for (const [key, value] of Object.entries(consumer)) {
				if (key === "queue") continue;
				if (key === "dead_letter_queue") out.deadLetterQueue = String(value);
				else if (key in QUEUE_CONSUMER_KEYS)
					out[QUEUE_CONSUMER_KEYS[key as keyof typeof QUEUE_CONSUMER_KEYS]] =
						Number(value);
				else
					adjust(`queue consumer ${out.queue} setting ${key} not carried over`);
			}
			return out;
		});

		const workflows: SelfhostWorkflow[] = [];
		for (const workflow of asArray(source.workflows)) {
			const binding = String(workflow.binding);
			const script = asString(workflow.script_name);
			const owner = coreWorker(script);
			if (!owner) {
				drop(
					"workflows",
					binding,
					"Workflow outside the core set",
					`runs in ${script}, which is not one of ${CORE_APP_IDS.join(", ")}`,
					"topology",
				);
				continue;
			}
			const name = String(workflow.name);
			bindings.push({
				name: binding,
				type: "workflow",
				worker: owner,
				workflow: name,
			});
			if (owner !== self) continue;
			const steps = asObject(workflow.limits)?.steps;
			workflows.push({
				name,
				className: String(workflow.class_name),
				...(typeof steps === "number" ? { steps } : {}),
			});
		}

		for (const binding of asArray(asObject(source.durable_objects)?.bindings)) {
			const name = String(binding.name);
			const script = asString(binding.script_name);
			const owner = coreWorker(script);
			if (!owner) {
				drop(
					"durable_objects",
					name,
					"Durable object outside the core set",
					`class ${String(binding.class_name)} lives in ${script}, which is not one of ${CORE_APP_IDS.join(", ")}`,
					"topology",
				);
				continue;
			}
			bindings.push({
				name,
				type: "durableObject",
				worker: owner,
				className: String(binding.class_name),
			});
		}

		const exportedClasses = Object.entries(
			asObject(source.exports) ?? {},
		).flatMap(([name, definition]) => {
			const exported = asObject(definition);
			if (exported?.type !== "durable-object") return [];
			if (exported.storage !== "sqlite")
				throw new Error(`${id}: exported class ${name} is not SQLite-backed`);
			return [name];
		});
		const durableObjectClasses = flattenMigrations(
			id,
			asArray(source.migrations),
			exportedClasses,
			adjustments,
		);

		for (const service of asArray(source.services)) {
			const name = String(service.binding);
			const worker = coreWorker(String(service.service));
			if (!worker) {
				drop(
					"services",
					name,
					"Service outside the core set",
					`targets ${String(service.service)}, which is not one of ${CORE_APP_IDS.join(", ")}`,
					"topology",
				);
				continue;
			}
			bindings.push({
				name,
				type: "service",
				worker,
				...(service.entrypoint
					? { entrypoint: String(service.entrypoint) }
					: {}),
			});
		}

		for (const limiter of asArray(source.ratelimits)) {
			const name = String(limiter.name);
			const simple = asObject(limiter.simple);
			const limit = Number(simple?.limit);
			const period = Number(simple?.period);
			if (!Number.isFinite(limit) || (period !== 10 && period !== 60))
				throw new Error(
					`${id}: rate limit ${name} needs a simple limit and a period of 10 or 60`,
				);
			bindings.push({
				name,
				type: "rateLimit",
				namespace: String(limiter.namespace_id),
				limit,
				period,
			});
		}
		if (asArray(source.ratelimits).length)
			adjust(
				"rate limits count in workerd's memory; a restart starts each window again",
			);

		for (const loader of asArray(source.worker_loaders))
			bindings.push({ name: String(loader.binding), type: "workerLoader" });

		const crons =
			(asObject(source.triggers)?.crons as string[] | undefined) ?? [];

		const assetsConfig = asObject(source.assets);
		let assets: SelfhostWorker["assets"] = null;
		if (assetsConfig) {
			assets = {};
			for (const key of [
				"html_handling",
				"not_found_handling",
				"run_worker_first",
			] as const)
				if (key in assetsConfig) assets[key] = assetsConfig[key] as Json;
			if (assetsConfig.binding)
				bindings.push({ name: String(assetsConfig.binding), type: "assets" });
		}

		for (const [key, category] of Object.entries(PROVIDER_KEYS)) {
			const value = source[key];
			if (!value) continue;
			const entries = Array.isArray(value)
				? asArray(value)
				: [asObject(value) ?? {}];
			const entrypoint = EU_ADAPTER_ENTRYPOINTS[key];
			for (const entry of entries) {
				const name = String(entry.binding ?? entry.name ?? key);
				if (entrypoint) {
					euProvidersUsed = true;
					bindings.push({
						name,
						type: "service",
						worker: euProvidersName,
						entrypoint,
					});
					adjust(
						`${category} ${name} served by the ${euProvidersName} Worker, which sends only to configured EU providers and refuses everything else`,
					);
				} else
					drop(
						key,
						name,
						category,
						"workerd has none for this Cloudflare product",
						"provider",
					);
			}
		}
		for (const [key, category] of Object.entries(PLATFORM_KEYS)) {
			const value = source[key];
			for (const entry of asArray(
				Array.isArray(value) ? value : [value ?? null],
			))
				drop(
					key,
					String(entry.binding),
					category,
					"workerd does not provide this binding",
					"platform",
				);
		}
		for (const key of IGNORED_SETTINGS)
			if (key in source) adjust(`setting ${key} not carried over`);

		const handled = new Set([
			"name",
			"main",
			"compatibility_date",
			"compatibility_flags",
			"vars",
			"secrets",
			"hyperdrive",
			"d1_databases",
			"kv_namespaces",
			"r2_buckets",
			"queues",
			"workflows",
			"durable_objects",
			"exports",
			"migrations",
			"services",
			"ratelimits",
			"worker_loaders",
			"triggers",
			"assets",
			...Object.keys(PROVIDER_KEYS),
			...Object.keys(PLATFORM_KEYS),
			...IGNORED_SETTINGS,
		]);
		const unknown = Object.keys(source).filter((key) => !handled.has(key));
		if (unknown.length)
			throw new Error(
				`${id}: config keys ${unknown.join(", ")} have no rule in the self-host profile`,
			);

		// This flag refuses a `cloudflare:` module inside a bundle, and
		// `cloudflare:email` is one here. It only speeds up starts, by loading a
		// split build in parts; a self-host bundle is a single file.
		const flags = (source.compatibility_flags as string[] | undefined) ?? [];
		const compatibilityFlags = flags.filter(
			(flag) => flag !== "new_module_registry",
		);
		if (compatibilityFlags.length < flags.length)
			adjust(
				"new_module_registry left out; it refuses the supplied cloudflare:email module",
			);

		return {
			id,
			name: self,
			compatibilityDate: String(source.compatibility_date),
			compatibilityFlags,
			bindings,
			durableObjectClasses,
			workflows,
			crons,
			consumers,
			assets,
			requiredSecrets: [...requiredSecrets].sort(),
			optionalSecrets: [],
			unsetVars: unsetVars.sort(),
		};
	});

	// A supplied var no config declares, such as an entitlement grant that is
	// normally set by an overlay, goes to every core Worker.
	const declared = new Set([
		"EU_PROVIDER_CATALOG",
		...workers.flatMap(({ bindings, unsetVars }) => [
			...bindings.map(({ name }) => name),
			...unsetVars,
		]),
	]);
	for (const [name, value] of Object.entries(supplied))
		if (!declared.has(name))
			for (const { bindings } of workers)
				bindings.push({ name, type: "text", value });

	if (euProvidersUsed)
		workers.push(
			euProvidersWorker(
				euProvidersName,
				String(workers[0]?.compatibilityDate),
				supplied.EU_PROVIDER_CATALOG ?? "[]",
			),
		);

	renameSharedWorkflows(workers, adjustments);
	return { env, prefix, workers, droppedBindings, adjustments };
}

/**
 * workerd needs a Workflow name to be unique across the whole config. Where
 * two Workers declare the same one, each gets its Worker's id appended.
 */
function renameSharedWorkflows(
	workers: SelfhostWorker[],
	adjustments: Adjustment[],
) {
	const owners = new Map<string, number>();
	for (const { workflows } of workers)
		for (const { name } of workflows)
			owners.set(name, (owners.get(name) ?? 0) + 1);
	const renamed = new Map<string, string>();
	for (const worker of workers)
		for (const workflow of worker.workflows) {
			if ((owners.get(workflow.name) ?? 0) < 2) continue;
			const name = `${workflow.name}-${worker.id}`;
			if (name.length > 64)
				throw new Error(`Workflow name ${name} is longer than 64 characters`);
			adjustments.push({
				app: worker.id,
				change: `Workflow ${workflow.name} renamed to ${name}: another Worker declares the same name`,
			});
			renamed.set(`${worker.name}/${workflow.name}`, name);
			workflow.name = name;
		}
	for (const worker of workers)
		for (const binding of worker.bindings)
			if (binding.type === "workflow")
				binding.workflow =
					renamed.get(`${binding.worker}/${binding.workflow}`) ??
					binding.workflow;
}

/**
 * The Worker that serves AI and Email from EU providers only. Each catalog
 * entry names the secret that holds its key, so those are bound too.
 */
function euProvidersWorker(
	name: string,
	compatibilityDate: string,
	catalog: string,
): SelfhostWorker {
	const credentials = [
		...new Set(
			asArray(JSON.parse(catalog) as Json).flatMap(
				(entry) => asString(entry.credentialRef) ?? [],
			),
		),
	].sort();
	return {
		id: EU_PROVIDERS,
		name,
		compatibilityDate,
		compatibilityFlags: ["nodejs_compat"],
		bindings: [
			{ name: "EU_PROVIDER_CATALOG", type: "text", value: catalog },
			...credentials.map((secret) => ({
				name: secret,
				type: "secret" as const,
			})),
		],
		durableObjectClasses: [],
		workflows: [],
		crons: [],
		consumers: [],
		assets: null,
		requiredSecrets: [],
		optionalSecrets: credentials,
		unsetVars: [],
	};
}
