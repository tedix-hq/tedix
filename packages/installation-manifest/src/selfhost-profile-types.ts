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

export interface SelfhostWorkerProfile {
	id: string;
	dir: string;
	/** The config as the runtime reads it. */
	config: JsonObject;
	/** Names the operator supplies through `.dev.vars` or `.env` next to the config. */
	requiredSecrets: string[];
	optionalSecrets: string[];
}

export interface RateLimiterProfile {
	scriptName: string;
	namespaces: { name: string; limit: number; period: number }[];
}

export interface SelfhostProfile {
	runtimeVersion: string;
	env: string;
	prefix: string;
	workers: SelfhostWorkerProfile[];
	rateLimiter: RateLimiterProfile | null;
	/** Name of the EU providers Worker, set when any app binds AI or Email. */
	euProviders: string | null;
	droppedBindings: DroppedBinding[];
	adjustments: Adjustment[];
}

export interface SelfhostProfileInput {
	id: CoreAppId;
	dir: string;
	/** Wrangler JSON for the app, as `readWorkerSourceConfig` returns it. */
	config: JsonObject;
}

export interface SelfhostProfileOptions {
	apps: SelfhostProfileInput[];
	env: string;
	prefix?: string;
}
