import type { CoreAppId } from "./selfhost-core-defaults";

export type Json =
	| boolean
	| null
	| number
	| string
	| Json[]
	| { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface DroppedBinding {
	app: string;
	/** Wrangler config key the binding came from. */
	key: string;
	binding: string;
	category: string;
	reason: string;
	/** `provider` entries are the list the provider-adapter work starts from. */
	followUp: "provider" | "platform" | "topology";
}

export interface Adjustment {
	app: string;
	change: string;
}

/** One entry of a Worker's `env`, in the terms a workerd config can express. */
export type SelfhostBinding = { name: string } & (
	| { type: "text"; value: string }
	| { type: "json"; value: Json }
	/** Read from the workerd process's environment at startup. */
	| { type: "secret" }
	| { type: "durableObject"; worker: string; className: string }
	| { type: "service"; worker: string; entrypoint?: string }
	| { type: "hyperdrive" }
	| { type: "d1"; database: string }
	| { type: "kv"; namespace: string }
	| { type: "r2"; bucket: string }
	| { type: "queue"; queue: string }
	| { type: "workflow"; worker: string; workflow: string }
	| { type: "rateLimit"; namespace: string; limit: number; period: number }
	| { type: "workerLoader" }
	| { type: "assets" }
);

export interface SelfhostWorkflow {
	name: string;
	className: string;
	steps?: number;
}

export interface SelfhostQueueConsumer {
	queue: string;
	maxBatchSize?: number;
	maxBatchTimeout?: number;
	maxRetries?: number;
	maxConcurrency?: number;
	retryDelay?: number;
	deadLetterQueue?: string;
}

export interface SelfhostAssets {
	html_handling?: Json;
	not_found_handling?: Json;
	run_worker_first?: Json;
}

export interface SelfhostWorker {
	/** Core app id, or `eu-providers`. */
	id: CoreAppId | "eu-providers";
	/** Service name in the workerd config. */
	name: string;
	compatibilityDate: string;
	compatibilityFlags: string[];
	bindings: SelfhostBinding[];
	/** Every class is SQLite-backed and stored on local disk. */
	durableObjectClasses: string[];
	workflows: SelfhostWorkflow[];
	crons: string[];
	consumers: SelfhostQueueConsumer[];
	assets: SelfhostAssets | null;
	/** Environment variables the operator sets before starting workerd. */
	requiredSecrets: string[];
	optionalSecrets: string[];
	/** Vars the checked-in config leaves to the deployment and nothing supplied. */
	unsetVars: string[];
}

export interface SelfhostProfile {
	env: string;
	prefix: string;
	workers: SelfhostWorker[];
	droppedBindings: DroppedBinding[];
	adjustments: Adjustment[];
}

export interface SelfhostProfileInput {
	id: CoreAppId;
	/** Wrangler JSON for the app, as `readWorkerSourceConfig` returns it. */
	config: JsonObject;
}

export interface SelfhostProfileOptions {
	apps: SelfhostProfileInput[];
	env: string;
	prefix?: string;
	/** Values for vars the checked-in configs do not hold. */
	vars?: Record<string, string>;
}
