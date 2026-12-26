/**
 * Render a self-host profile as one workerd `config.capnp`.
 *
 * D1, KV, R2, Queues, Workflows, cron triggers and rate limits are Workers
 * that workerd carries inside its binary (`bundled = "/workerd/<name>.js"`).
 * The services and bindings here have the same shape as the ones workerd's
 * own Wrangler mode builds (`src/workerd/server/cli/project.rs`), shared by
 * every core Worker. They need `--experimental`.
 */

import { join } from "node:path";
import type {
	Json,
	SelfhostBinding,
	SelfhostProfile,
	SelfhostWorker,
} from "./selfhost-profile-types";

export interface SelfhostModule {
	/** Name relative to the bundle root, so relative imports resolve. */
	name: string;
	/** workerd module type, such as `esModule` or `wasm`. */
	type: string;
	/** File to embed, relative to the config file. */
	path: string;
}

export interface CapnpInput {
	profile: SelfhostProfile;
	/** Modules of each Worker by service name, the main module first. */
	modules: Record<string, SelfhostModule[]>;
	/** Loopback or private Postgres the Hyperdrive bindings connect to. */
	database: {
		address: string;
		name: string;
		user: string;
		/** File holding the password, relative to the config file. */
		passwordFile: string;
	};
	/** Absolute directory for everything the installation stores. */
	stateDir: string;
	/** Static files of each Worker that has them, by service name. */
	assets: Record<
		string,
		{ directory: string; headers?: string; redirects?: string; ignore?: string }
	>;
	/** Loopback port of each Worker that listens, by service name. */
	ports: Record<string, number>;
}

/** Files of the log database step, relative to its config file. */
export const LOG_SCHEMA_CONFIG = "log-schema.capnp";
export const LOG_SCHEMA_WORKER = "log-schema.js";
export const LOG_SCHEMA_MIGRATIONS = "log-schema-migrations.json";

export interface CapnpOutput {
	config: string;
	/** Config of the step that creates the tables of the log databases. */
	logSchemaConfig: string;
	/** Directories that must exist before workerd starts. */
	directories: string[];
}

/** A Cap'n Proto value: a record is a struct, an array is a list. */
type Value =
	| string
	| boolean
	| Value[]
	| { [key: string]: Value | undefined }
	| { embed: string };

const DATE = "2026-01-01";
const PRESERVE_NON_RETRYABLE = "workflows_preserve_non_retryable_error_message";
/** The key workerd gives the Durable Object namespace of a Workflow. */
const WORKFLOW_NAMESPACE = "miniflare-workflows-";

function quote(text: string): string {
	// Cap'n Proto has `\xNN` escapes and no `\uNNNN`.
	return JSON.stringify(text).replace(/\\u00([0-9a-f]{2})/g, "\\x$1");
}

function render(value: Value, indent: string): string {
	if (typeof value === "string") return quote(value);
	if (typeof value === "boolean") return String(value);
	const inner = `${indent}  `;
	if (Array.isArray(value))
		return value.length
			? `[\n${value.map((item) => `${inner}${render(item, inner)},`).join("\n")}\n${indent}]`
			: "[]";
	if (typeof value.embed === "string") return `embed ${quote(value.embed)}`;
	const fields = Object.entries(value).filter(
		(entry): entry is [string, Value] => entry[1] !== undefined,
	);
	return fields.length
		? `(\n${fields.map(([key, field]) => `${inner}${key} = ${render(field, inner)},`).join("\n")}\n${indent})`
		: "()";
}

function designator(name: string, entrypoint?: string, props?: Json): Value {
	return {
		name,
		entrypoint,
		props: props === undefined ? undefined : { json: JSON.stringify(props) },
	};
}

/** The binding as the API module `moduleName` over the service `fetcher`. */
function wrapped(name: string, moduleName: string, fetcher: Value): Value {
	return {
		name,
		wrapped: {
			moduleName,
			innerBindings: [{ name: "fetcher", service: fetcher }],
		},
	};
}

/** A service running a module carried inside the workerd binary. */
function bundledService(
	name: string,
	module: string,
	options: {
		bindings: Value[];
		flags?: string[];
		className?: string;
		storage?: string;
	},
): Value {
	return {
		name,
		worker: {
			modules: [{ name: module, bundled: `/workerd/${module}` }],
			compatibilityDate: DATE,
			compatibilityFlags: options.flags,
			durableObjectNamespaces: options.className
				? [
						{
							className: options.className,
							uniqueKey: options.className,
							enableSql: true,
						},
					]
				: undefined,
			durableObjectStorage: options.storage
				? { localDisk: options.storage }
				: undefined,
			bindings: options.bindings,
		},
	};
}

/** The D1 service, over a disk service named `<name>-storage`. */
function d1Service(name: string): Value {
	return bundledService(name, "d1.js", {
		className: "D1Database",
		storage: `${name}-storage`,
		bindings: [{ name: "DATABASE", durableObjectNamespace: "D1Database" }],
	});
}

function d1Binding(name: string, service: string, database: string): Value {
	return wrapped(
		name,
		"cloudflare-internal:d1-api",
		designator(service, undefined, { database }),
	);
}

function document(services: Value[], sockets: Value[]): string {
	return [
		"# Generated by the Tedix self-host profile. Do not edit.",
		'using Workerd = import "/workerd/workerd.capnp";',
		"",
		`const config :Workerd.Config = ${render({ services, sockets }, "")};`,
		"",
	].join("\n");
}

/** The API's log databases on the same D1 service and storage, and no socket. */
function renderLogSchemaConfig(
	profile: SelfhostProfile,
	storage: Value,
	d1: string,
): string {
	const databases = profile.workers.flatMap((worker) =>
		worker.bindings.flatMap((entry) =>
			entry.type === "d1" && /^LOGS_DB(?:_\d+)?$/.test(entry.name)
				? [entry]
				: [],
		),
	);
	return document(
		[
			storage,
			d1Service(d1),
			{
				name: "log-schema",
				worker: {
					modules: [
						{ name: LOG_SCHEMA_WORKER, esModule: { embed: LOG_SCHEMA_WORKER } },
					],
					compatibilityDate: DATE,
					bindings: [
						{ name: "MODE", fromEnvironment: "MODE" },
						{ name: "MIGRATIONS", json: { embed: LOG_SCHEMA_MIGRATIONS } },
						{
							name: "DATABASES",
							json: JSON.stringify(databases.map(({ name }) => name)),
						},
						...databases.map(({ name, database }) =>
							d1Binding(name, d1, database),
						),
					],
				},
			},
		],
		[],
	);
}

export function renderWorkerdConfig(input: CapnpInput): CapnpOutput {
	const { profile, database, stateDir } = input;
	const shared = (kind: string) => `${profile.prefix}-${kind}`;
	const services: Value[] = [];
	const directories: string[] = [];

	const disk = (name: string, directory: string): Value => {
		const path = join(stateDir, directory);
		directories.push(path);
		const service = { name, disk: { path, writable: true } };
		services.push(service);
		return service;
	};

	const bundled = (...args: Parameters<typeof bundledService>) =>
		services.push(bundledService(...args));

	const binding = (worker: SelfhostWorker, entry: SelfhostBinding): Value => {
		const { name } = entry;
		switch (entry.type) {
			case "text":
				return { name, text: entry.value };
			case "json":
				return { name, json: JSON.stringify(entry.value) };
			case "secret":
				return { name, fromEnvironment: name };
			case "durableObject":
				return {
					name,
					durableObjectNamespace:
						entry.worker === worker.name
							? entry.className
							: { className: entry.className, serviceName: entry.worker },
				};
			case "service":
				return { name, service: designator(entry.worker, entry.entrypoint) };
			case "hyperdrive":
				return {
					name,
					hyperdrive: {
						designator: shared("postgres"),
						database: database.name,
						user: database.user,
						password: { embed: database.passwordFile },
						scheme: "postgres",
					},
				};
			case "d1":
				return d1Binding(name, shared("d1"), entry.database);
			case "kv":
				return {
					name,
					kvNamespace: designator(shared("kv"), undefined, {
						namespace: entry.namespace,
					}),
				};
			case "r2":
				return {
					name,
					r2Bucket: designator(shared("r2"), undefined, {
						bucket: entry.bucket,
					}),
				};
			case "queue":
				return {
					name,
					queue: designator(shared("queues"), undefined, {
						queue: entry.queue,
					}),
				};
			case "workflow":
				return wrapped(
					name,
					"cloudflare-internal:workflows-api",
					designator(`${entry.worker}-workflows`, "WorkflowBinding", {
						workflow: entry.workflow,
					}),
				);
			case "rateLimit":
				return {
					name,
					service: designator(shared("ratelimit"), "RateLimit", {
						namespace: entry.namespace,
						limit: entry.limit,
						period: entry.period,
					}),
				};
			case "workerLoader":
				return { name, workerLoader: {} };
			case "assets":
				return {
					name,
					service: designator(`${worker.name}-assets`, "AssetWorker"),
				};
		}
	};

	for (const worker of profile.workers) {
		const modules = input.modules[worker.name];
		if (!modules?.length)
			throw new Error(`${worker.name}: no modules to embed`);
		services.push({
			name: worker.name,
			worker: {
				modules: modules.map((module) => ({
					name: module.name,
					[module.type]: { embed: module.path },
				})),
				compatibilityDate: worker.compatibilityDate,
				compatibilityFlags: worker.compatibilityFlags,
				bindings: worker.bindings.map((entry) => binding(worker, entry)),
				durableObjectNamespaces: worker.durableObjectClasses.map(
					(className) => ({
						className,
						uniqueKey: `${worker.name}-${className}`,
						enableSql: true,
					}),
				),
				durableObjectStorage: worker.durableObjectClasses.length
					? { localDisk: shared("do") }
					: undefined,
				workflowsEngine: worker.workflows.length
					? {
							actorClass: designator(`${worker.name}-workflows`, "Engine"),
							workflows: worker.workflows.map((workflow) => ({
								className: workflow.className,
								name: workflow.name,
								bindingService: designator(
									`${worker.name}-workflows`,
									"WorkflowBinding",
									{ workflow: workflow.name },
								),
							})),
						}
					: undefined,
				cacheApiOutbound: shared("cache"),
			},
		});

		if (worker.workflows.length) {
			const name = `${worker.name}-workflows`;
			// Cloudflare keeps a step's NonRetryableError message from this date.
			const preserve =
				worker.compatibilityDate >= "2026-05-14" ||
				worker.compatibilityFlags.includes(PRESERVE_NON_RETRYABLE);
			disk(`${name}-storage`, `workflows/${worker.name}`);
			bundled(name, "workflows.js", {
				flags: preserve ? [PRESERVE_NON_RETRYABLE] : undefined,
				storage: `${name}-storage`,
				bindings: [
					...worker.workflows.map((workflow) => ({
						name: `workflow:${workflow.name}`,
						durableObjectNamespace: {
							className: `${WORKFLOW_NAMESPACE}${workflow.name}`,
							serviceName: worker.name,
						},
					})),
					{
						name: "WORKFLOWS",
						json: JSON.stringify(
							Object.fromEntries(
								worker.workflows.map(({ name, steps }) => [
									name,
									steps === undefined ? {} : { steps },
								]),
							),
						),
					},
				],
			});
		}

		if (worker.crons.length) {
			const name = `${worker.name}-cron`;
			disk(`${name}-storage`, `cron/${worker.name}`);
			bundled(name, "cron.js", {
				flags: ["service_binding_extra_handlers"],
				className: "Schedule",
				storage: `${name}-storage`,
				bindings: [
					{ name: "SCHEDULE", durableObjectNamespace: "Schedule" },
					{
						name: "CRONS",
						json: JSON.stringify({ [worker.name]: worker.crons }),
					},
					{ name: worker.name, service: designator(worker.name) },
				],
			});
		}

		const assets = input.assets[worker.name];
		if (worker.assets) {
			if (!assets) throw new Error(`${worker.name}: no static files`);
			services.push({
				name: `${worker.name}-assets`,
				assets: {
					path: assets.directory,
					config: JSON.stringify({
						...worker.assets,
						headers: assets.headers,
						redirects: assets.redirects,
						ignore: assets.ignore,
					}),
					userWorker: designator(worker.name),
				},
			});
		}
	}

	const uses = (type: SelfhostBinding["type"]) =>
		profile.workers.some((worker) =>
			worker.bindings.some((entry) => entry.type === type),
		);

	if (profile.workers.some((worker) => worker.durableObjectClasses.length))
		disk(shared("do"), "durable-objects");
	if (uses("hyperdrive"))
		services.push({
			name: shared("postgres"),
			external: { address: database.address, tcp: {} },
		});
	const d1Storage = disk(`${shared("d1")}-storage`, "d1");
	services.push(d1Service(shared("d1")));
	if (uses("kv")) {
		disk(`${shared("kv")}-storage`, "kv");
		disk(`${shared("kv")}-blobs`, "kv/blobs");
		bundled(shared("kv"), "kv.js", {
			className: "KVNamespace",
			storage: `${shared("kv")}-storage`,
			bindings: [
				{ name: "SHARD", durableObjectNamespace: "KVNamespace" },
				{ name: "BLOBS", service: designator(`${shared("kv")}-blobs`) },
			],
		});
	}
	if (uses("r2")) {
		disk(`${shared("r2")}-storage`, "r2");
		services.push({
			name: `${shared("r2")}-blobs`,
			bucket: { path: "r2", localDisk: `${shared("r2")}-storage` },
		});
		bundled(shared("r2"), "r2.js", {
			storage: `${shared("r2")}-storage`,
			bindings: [
				{ name: "BLOBS", service: designator(`${shared("r2")}-blobs`) },
			],
		});
	}

	const consuming = profile.workers.filter((worker) => worker.consumers.length);
	if (consuming.length > 1)
		throw new Error("more than one core Worker consumes queues");
	const consumer = consuming[0];
	if (consumer || uses("queue")) {
		disk(`${shared("queues")}-storage`, "queues");
		bundled(shared("queues"), "queues.js", {
			flags: ["service_binding_extra_handlers"],
			className: "QueueShard",
			storage: `${shared("queues")}-storage`,
			bindings: [
				{ name: "SHARD", durableObjectNamespace: "QueueShard" },
				{
					name: "CONSUMERS",
					json: JSON.stringify(
						Object.fromEntries(
							(consumer?.consumers ?? []).map(({ queue, ...settings }) => [
								queue,
								{ consumer: "worker", ...settings },
							]),
						),
					),
				},
				...(consumer
					? [{ name: "worker", service: designator(consumer.name) }]
					: []),
			],
		});
	}
	if (uses("rateLimit"))
		bundled(shared("ratelimit"), "ratelimit.js", { bindings: [] });

	const cache = join(stateDir, "cache");
	directories.push(cache);
	services.push({ name: shared("cache"), cache: { path: cache } });

	const sockets: Value[] = profile.workers.flatMap((worker) => {
		const port = input.ports[worker.name];
		if (port === undefined) return [];
		return [
			{
				name: worker.id,
				address: `127.0.0.1:${port}`,
				http: {},
				service: worker.assets ? `${worker.name}-assets` : worker.name,
			},
		];
	});

	return {
		config: document(services, sockets),
		logSchemaConfig: renderLogSchemaConfig(profile, d1Storage, shared("d1")),
		directories,
	};
}
