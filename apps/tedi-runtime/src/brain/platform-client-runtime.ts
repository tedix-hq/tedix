import type {
	TediArtifact,
	TediRuntimeEvent,
} from "@tedix/api-contract/schemas/cognitive-runtime";
import type { RecordArtifactInput } from "@tedix/api-contract/schemas/cognitive-runtime-artifacts";
import type {
	HarnessEvalResult,
	HarnessEvalRun,
} from "@tedix/api-contract/schemas/harness-eval";
import type { TraceBundle } from "@tedix/api-contract/schemas/harness-trace-bundle";
import type { HarnessVersion } from "@tedix/api-contract/schemas/harness-version";
import type { PlatformClientRequest } from "./platform-client";

export type StopRuntimeRunResult =
	| { ok: true; event?: TediRuntimeEvent }
	| { ok: false; reason: string };

export interface PlatformClientRuntime {
	recordRuntimeEvent(event: TediRuntimeEvent): Promise<unknown>;
	recordArtifact(input: RecordArtifactInput): Promise<unknown>;
	getArtifact(params: {
		artifactId: string;
		forConversationId?: string;
	}): Promise<{ artifact: TediArtifact }>;
	listArtifacts(params: {
		conversationId?: string;
		runId?: string;
		kind?: TediArtifact["kind"];
		name?: string;
		uris?: string[];
		forConversationId?: string;
		limit?: number;
	}): Promise<{ artifacts: TediArtifact[]; nextCursor?: string | null }>;
	getMemoryOwnership(): Promise<{ alwaysPersonal: boolean }>;
	listRuntimeEvents(params: {
		runId?: string;
		kind?: TediRuntimeEvent["kind"];
		conversationId?: string;
		limit?: number;
		before?: string;
		since?: string;
	}): Promise<{ events: TediRuntimeEvent[]; nextBefore?: string | null }>;
	stopRuntimeRun(params: {
		runId: string;
		conversationId?: string;
		reason?: string;
	}): Promise<StopRuntimeRunResult>;
	/**
	 * Ensure an `active` HarnessVersion exists whose `components` content-hash
	 * set matches the supplied one. Server decides bump vs no-op by diffing
	 * against the current active version. `tediId` is injected from config.
	 */
	ensureActiveHarnessVersion(params: {
		components: Record<string, string>;
		runtimeKind?: string;
		reason?: string;
		orgId?: string;
		/** Trace-safety policy id in force; stamped onto the version row. */
		traceSafetyPolicyId?: string;
	}): Promise<{ version: HarnessVersion; bumped: boolean }>;
	/** Persist a per-run trace bundle (idempotent on its deterministic id). */
	recordTraceBundle(bundle: TraceBundle): Promise<{ bundle: TraceBundle }>;
	/**
	 * Persist one HarnessEvalResult — the leaf scored record for a harness
	 * version. Idempotent on its deterministic `id`. Used by live-turn scoring
	 * (Slice B) to accumulate a real meanScore from production episodes.
	 */
	recordEvalResult(
		result: HarnessEvalResult,
	): Promise<{ result: HarnessEvalResult }>;
	/**
	 * Persist one HarnessEvalRun (N results rolled up on one lane). Idempotent on
	 * its deterministic `id`. The post-write stamp on the api side merges
	 * `latestEval` onto the version metadata + marks promotable candidates.
	 */
	recordEvalRun(run: HarnessEvalRun): Promise<{ run: HarnessEvalRun }>;
}

export const runtimeMethods = {
	/**
	 * Durable execution stamp for a cognitive cron fire. `phase: "started"`
	 * marks the fire running at dispatch; `phase: "finished"` seals it
	 * success/failure with a JSON transitions summary. Writes the
	 * `tedi_cron_executions` ledger `flywheel.get_flywheel_cron_status` reads.
	 */
	async recordCronExecution(
		this: PlatformClientRequest,
		stamp: {
			fireKey: string;
			cronName: string;
			runId?: string;
			startedAt: string;
			phase: "started" | "finished";
			status?: "success" | "failure";
			finishedAt?: string;
			transitions?: Record<string, unknown>;
			error?: string;
		},
	): Promise<{ ok: boolean }> {
		return this.rpc("flywheelHealth", "recordCronExecution", {
			tediId: this.tediId,
			...stamp,
		});
	},

	async recordRuntimeEvent(
		this: PlatformClientRequest,
		event: TediRuntimeEvent,
	): Promise<unknown> {
		return this.rpc("cognitiveRuntime", "recordEvent", event);
	},

	async recordArtifact(
		this: PlatformClientRequest,
		input: RecordArtifactInput,
	): Promise<unknown> {
		return this.rpc("cognitiveRuntime", "recordArtifact", input);
	},

	async getArtifact(
		this: PlatformClientRequest,
		params: {
			artifactId: string;
			forConversationId?: string;
		},
	): Promise<{ artifact: TediArtifact }> {
		return this.rpc("cognitiveRuntime", "getArtifact", {
			tediId: this.tediId,
			...params,
		});
	},

	async getMemoryOwnership(
		this: PlatformClientRequest,
	): Promise<{ alwaysPersonal: boolean }> {
		return this.rpc("cognitiveRuntime", "getMemoryOwnership", {
			tediId: this.tediId,
		});
	},

	async listArtifacts(
		this: PlatformClientRequest,
		params: {
			conversationId?: string;
			runId?: string;
			kind?: TediArtifact["kind"];
			name?: string;
			uris?: string[];
			forConversationId?: string;
			limit?: number;
		},
	): Promise<{ artifacts: TediArtifact[]; nextCursor?: string | null }> {
		return this.rpc("cognitiveRuntime", "listArtifacts", {
			tediId: this.tediId,
			...params,
		});
	},

	async listRuntimeEvents(
		this: PlatformClientRequest,
		params: {
			runId?: string;
			kind?: TediRuntimeEvent["kind"];
			conversationId?: string;
			limit?: number;
			before?: string;
			since?: string;
		},
	): Promise<{ events: TediRuntimeEvent[]; nextBefore?: string | null }> {
		return this.rpc("cognitiveRuntime", "listEvents", {
			tediId: this.tediId,
			...params,
		});
	},

	async stopRuntimeRun(
		this: PlatformClientRequest,
		params: {
			runId: string;
			conversationId?: string;
			reason?: string;
		},
	): Promise<StopRuntimeRunResult> {
		return this.rpc("cognitiveRuntime", "stopRun", {
			tediId: this.tediId,
			...params,
		});
	},

	async ensureActiveHarnessVersion(
		this: PlatformClientRequest,
		params: {
			components: Record<string, string>;
			runtimeKind?: string;
			reason?: string;
			orgId?: string;
			traceSafetyPolicyId?: string;
		},
	): Promise<{ version: HarnessVersion; bumped: boolean }> {
		return this.rpc("harness", "ensureActiveHarnessVersion", {
			tediId: this.tediId,
			components: params.components,
			...(params.runtimeKind ? { runtimeKind: params.runtimeKind } : {}),
			...(params.reason ? { reason: params.reason } : {}),
			...(params.traceSafetyPolicyId
				? { traceSafetyPolicyId: params.traceSafetyPolicyId }
				: {}),
			...((params.orgId ?? this.organizationId)
				? { orgId: params.orgId ?? this.organizationId }
				: {}),
		});
	},

	async recordTraceBundle(
		this: PlatformClientRequest,
		bundle: TraceBundle,
	): Promise<{ bundle: TraceBundle }> {
		return this.rpc("harness", "recordTraceBundle", bundle);
	},

	async recordEvalResult(
		this: PlatformClientRequest,
		result: HarnessEvalResult,
	): Promise<{ result: HarnessEvalResult }> {
		return this.rpc("harness", "recordEvalResult", result);
	},

	async recordEvalRun(
		this: PlatformClientRequest,
		run: HarnessEvalRun,
	): Promise<{ run: HarnessEvalRun }> {
		return this.rpc("harness", "recordEvalRun", run);
	},
};
