/**
 * Self-host build profile.
 *
 * Turns the checked-in Worker configs of the core set into configs that
 * the self-host runtime accepts, for one selected environment. Nothing here edits a
 * checked-in config; every binding the runtime cannot run is either rewritten
 * (Hyperdrive, rate limits, duplicate R2 buckets) or left out and listed in the
 * report so the provider work that follows knows what is missing.
 */

import {
	ASSET_DIRECTORIES,
	CORE_APP_IDS,
	CORE_DATABASE_VARS,
	SELFHOST_RUNTIME_VERSION,
} from "./selfhost-core-defaults";
import type {
	Adjustment,
	DroppedBinding,
	Json,
	JsonObject,
	SelfhostProfile,
	SelfhostProfileOptions,
	SelfhostWorkerProfile,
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

/** Provider bindings the runtime cannot run, with the roadmap area that replaces them. */
const PROVIDER_KEYS: Record<string, string> = {
	ai: "AI",
	browser: "Browser",
	send_email: "Email",
	images: "Images",
	analytics_engine_datasets: "Analytics",
	ai_search_namespaces: "AI Search",
	k2: "Agent Memory",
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

/** Top-level settings the runtime does not model. They change nothing the Worker's code can see. */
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
	"secrets",
	"routes",
	"route",
];

const QUEUE_CONSUMER_KEYS = new Set([
	"queue",
	"max_batch_size",
	"max_batch_timeout",
	"max_retries",
	"dead_letter_queue",
	"max_concurrency",
	"retry_delay",
]);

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

function kebab(binding: string): string {
	return binding.toLowerCase().replaceAll("_", "-");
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
					`${app}: migration ${String(migration.tag)} uses ${key}, which the runtime cannot replay`,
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
			change: `replayed ${migrations.length} migrations into one new_sqlite_classes list; a fresh self-host installation has no earlier state to migrate`,
		});
	return live;
}

export function buildSelfhostProfile(
	options: SelfhostProfileOptions,
): SelfhostProfile {
	const { env } = options;
	const prefix = options.prefix ?? "tedix";
	const droppedBindings: DroppedBinding[] = [];
	const adjustments: Adjustment[] = [];

	const resolved = options.apps.map((app) => ({
		app,
		source: resolveEnvironment(app.config, env),
	}));
	const scriptNames = new Map<string, string>();
	for (const { app, source } of resolved)
		scriptNames.set(baseName(String(source.name), env), `${prefix}-${app.id}`);
	const rateLimiterName = `${prefix}-rate-limiter`;
	const euProvidersName = `${prefix}-eu-providers`;
	let euProvidersUsed = false;
	const namespaces = new Map<string, { limit: number; period: number }>();

	const workers = resolved.map(({ app, source }): SelfhostWorkerProfile => {
		const id = app.id;
		const self = baseName(String(source.name), env);
		const config: JsonObject = { name: `${prefix}-${id}` };
		if (source.main) config.main = source.main;
		if (source.compatibility_date)
			config.compatibility_date = source.compatibility_date;
		if (source.compatibility_flags)
			config.compatibility_flags = source.compatibility_flags;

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

		// Vars: the runtime takes strings only, and the core store is Postgres.
		const vars: JsonObject = {};
		for (const [name, value] of Object.entries(asObject(source.vars) ?? {})) {
			if (typeof value === "string") vars[name] = value;
			else {
				vars[name] =
					typeof value === "object" ? JSON.stringify(value) : String(value);
				adjustments.push({
					app: id,
					change: `var ${name} converted to a string`,
				});
			}
		}
		if (vars.CORE_STORE !== "postgres")
			adjustments.push({
				app: id,
				change: `CORE_STORE set to postgres (was ${JSON.stringify(vars.CORE_STORE ?? null)})`,
			});
		vars.CORE_STORE = "postgres";
		config.vars = vars;

		const requiredSecrets = [
			...((asObject(source.secrets)?.required as string[] | undefined) ?? []),
		];
		const optionalSecrets: string[] = [];
		for (const hyperdrive of asArray(source.hyperdrive)) {
			const binding = String(hyperdrive.binding);
			const variable =
				CORE_DATABASE_VARS[binding as keyof typeof CORE_DATABASE_VARS];
			if (!variable)
				throw new Error(
					`${id}: Hyperdrive binding ${binding} has no self-host variable`,
				);
			(binding === "CORE_HYPERDRIVE" ? requiredSecrets : optionalSecrets).push(
				variable,
			);
			adjustments.push({
				app: id,
				change: `Hyperdrive ${binding} replaced by the secret ${variable}`,
			});
		}

		const d1 = asArray(source.d1_databases).map((database) => {
			const out: JsonObject = {
				binding: database.binding ?? null,
				database_name: database.database_name ?? null,
			};
			if (database.database_id) out.database_id = database.database_id;
			return out;
		});
		if (d1.length) config.d1_databases = d1;

		const kv = asArray(source.kv_namespaces).map((namespace) => ({
			binding: namespace.binding ?? null,
			id: namespace.id ?? null,
		}));
		if (kv.length) config.kv_namespaces = kv;

		// The runtime rejects two bindings that name one bucket and has no
		// jurisdiction. The first binding keeps the bucket name; each further
		// binding to the same bucket gets its own, so those stores no longer
		// share objects.
		const bucketOwners = new Map<string, string>();
		const r2 = asArray(source.r2_buckets).map((bucket) => {
			const binding = String(bucket.binding);
			const original = String(bucket.bucket_name);
			let name = original;
			if (bucketOwners.has(original)) {
				name = `${original}-${kebab(binding)}`;
				if (name.length > 64)
					throw new Error(
						`${id}: R2 alias ${name} is longer than 64 characters`,
					);
				adjustments.push({
					app: id,
					change: `R2 ${binding} uses bucket ${name} instead of ${original}, which ${bucketOwners.get(original)} already uses; the two no longer share objects`,
				});
			} else bucketOwners.set(original, binding);
			if (bucket.jurisdiction)
				adjustments.push({
					app: id,
					change: `R2 ${binding} jurisdiction ${String(bucket.jurisdiction)} not carried over; the runtime places buckets by where the operator runs it`,
				});
			return { binding, bucket_name: name };
		});
		if (r2.length) config.r2_buckets = r2;

		const queues = asObject(source.queues);
		if (queues) {
			const out: JsonObject = {};
			const producers = asArray(queues.producers).map((producer) => ({
				binding: producer.binding ?? null,
				queue: producer.queue ?? null,
			}));
			if (producers.length) out.producers = producers;
			const consumers = asArray(queues.consumers).map((consumer) => {
				const kept: JsonObject = {};
				for (const [key, value] of Object.entries(consumer)) {
					if (QUEUE_CONSUMER_KEYS.has(key)) kept[key] = value;
					else
						adjustments.push({
							app: id,
							change: `queue consumer ${String(consumer.queue)} setting ${key} not carried over`,
						});
				}
				return kept;
			});
			if (consumers.length) out.consumers = consumers;
			if (Object.keys(out).length) config.queues = out;
		}

		const workflows: JsonObject[] = [];
		for (const workflow of asArray(source.workflows)) {
			const binding = String(workflow.binding);
			const script = asString(workflow.script_name);
			if (script && baseName(script, env) !== self) {
				drop(
					"workflows",
					binding,
					"Cross-worker workflow",
					`runs in ${script}; the runtime runs a workflow only in the script that declares it`,
					"topology",
				);
				continue;
			}
			if (workflow.limits)
				adjustments.push({
					app: id,
					change: `workflow ${binding} limits ${JSON.stringify(workflow.limits)} not carried over`,
				});
			workflows.push({
				binding,
				name: workflow.name ?? null,
				class_name: workflow.class_name ?? null,
			});
		}
		if (workflows.length) config.workflows = workflows;

		const durableObjects: JsonObject[] = [];
		for (const binding of asArray(asObject(source.durable_objects)?.bindings)) {
			const script = asString(binding.script_name);
			if (script && baseName(script, env) !== self) {
				drop(
					"durable_objects",
					String(binding.name),
					"Cross-worker durable object",
					`class ${String(binding.class_name)} lives in ${script}; the runtime binds only classes of the same script`,
					"topology",
				);
				continue;
			}
			durableObjects.push({
				name: binding.name ?? null,
				class_name: binding.class_name ?? null,
			});
		}
		if (durableObjects.length)
			config.durable_objects = { bindings: durableObjects };

		const exportedClasses = Object.entries(
			asObject(source.exports) ?? {},
		).flatMap(([name, definition]) => {
			const exported = asObject(definition);
			if (exported?.type !== "durable-object") return [];
			if (exported.storage !== "sqlite")
				throw new Error(`${id}: exported class ${name} is not SQLite-backed`);
			return [name];
		});
		const sqliteClasses = flattenMigrations(
			id,
			asArray(source.migrations),
			exportedClasses,
			adjustments,
		);
		if (sqliteClasses.length)
			config.migrations = [
				{ tag: "selfhost-v1", new_sqlite_classes: sqliteClasses },
			];

		const services: JsonObject[] = [];
		for (const service of asArray(source.services)) {
			const binding = String(service.binding);
			const target = scriptNames.get(baseName(String(service.service), env));
			if (!target) {
				drop(
					"services",
					binding,
					"Service outside the core set",
					`targets ${String(service.service)}, which is not one of ${CORE_APP_IDS.join(", ")}`,
					"topology",
				);
				continue;
			}
			const out: JsonObject = { binding, service: target };
			if (service.entrypoint) out.entrypoint = service.entrypoint;
			services.push(out);
		}
		const limiters = asArray(source.ratelimits);
		for (const limiter of limiters) {
			const name = String(limiter.name);
			const simple = asObject(limiter.simple);
			const limit = Number(simple?.limit);
			const period = Number(simple?.period);
			if (!Number.isFinite(limit) || !Number.isFinite(period))
				throw new Error(
					`${id}: rate limit ${name} has no simple limit and period`,
				);
			const existing = namespaces.get(name);
			if (existing && (existing.limit !== limit || existing.period !== period))
				throw new Error(
					`rate limit ${name} is declared with two different limits`,
				);
			namespaces.set(name, { limit, period });
			services.push({
				binding: name,
				service: rateLimiterName,
				entrypoint: name,
			});
			adjustments.push({
				app: id,
				change: `rate limit ${name} (${limit} per ${period}s) served by the ${rateLimiterName} Worker`,
			});
		}
		const loaders = asArray(source.worker_loaders).map((loader) => ({
			binding: loader.binding ?? null,
		}));
		if (loaders.length) config.worker_loaders = loaders;

		const crons = asObject(source.triggers)?.crons;
		if (Array.isArray(crons) && crons.length) config.triggers = { crons };

		const assets = asObject(source.assets);
		if (assets) {
			const directory = ASSET_DIRECTORIES[id];
			if (!directory) throw new Error(`${id}: no asset directory is known`);
			const out: JsonObject = { directory };
			for (const key of [
				"binding",
				"html_handling",
				"not_found_handling",
				"run_worker_first",
			])
				if (key in assets) out[key] = assets[key] as Json;
			config.assets = out;
		}

		for (const [key, category] of Object.entries(PROVIDER_KEYS)) {
			const value = source[key];
			const entrypoint = EU_ADAPTER_ENTRYPOINTS[key];
			if (entrypoint && value) {
				for (const entry of Array.isArray(value)
					? asArray(value)
					: [asObject(value) ?? {}]) {
					const binding = String(entry.binding ?? entry.name ?? key);
					services.push({ binding, service: euProvidersName, entrypoint });
					adjustments.push({
						app: id,
						change: `${category} ${binding} served by the ${euProvidersName} Worker, which sends only to configured EU providers and refuses everything else`,
					});
				}
				euProvidersUsed = true;
				continue;
			}
			for (const entry of Array.isArray(value)
				? asArray(value)
				: value
					? [asObject(value) ?? {}]
					: [])
				drop(
					key,
					String(entry.binding ?? entry.name ?? key),
					category,
					"the runtime has none for this Cloudflare product",
					"provider",
				);
		}
		if (services.length) config.services = services;
		for (const [key, category] of Object.entries(PLATFORM_KEYS)) {
			const value = source[key];
			for (const entry of asArray(
				Array.isArray(value) ? value : [value ?? null],
			))
				drop(
					key,
					String(entry.binding),
					category,
					"the runtime does not provide this binding",
					"platform",
				);
		}
		for (const key of IGNORED_SETTINGS)
			if (key in source)
				adjustments.push({
					app: id,
					change: `setting ${key} not carried over`,
				});

		const handled = new Set([
			"name",
			"main",
			"compatibility_date",
			"compatibility_flags",
			"vars",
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

		return {
			id,
			dir: app.dir,
			config,
			requiredSecrets: [...new Set(requiredSecrets)].sort(),
			optionalSecrets: [...new Set(optionalSecrets)].sort(),
		};
	});

	return {
		runtimeVersion: SELFHOST_RUNTIME_VERSION,
		env,
		prefix,
		workers,
		rateLimiter: namespaces.size
			? {
					scriptName: rateLimiterName,
					namespaces: [...namespaces.entries()]
						.map(([name, value]) => ({ name, ...value }))
						.sort((left, right) => left.name.localeCompare(right.name)),
				}
			: null,
		euProviders: euProvidersUsed ? euProvidersName : null,
		droppedBindings,
		adjustments,
	};
}
