import { DurableObject } from "cloudflare:workers";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceLog } from "./log";
import type { ModelPort } from "./model";
import {
	COMPATIBILITY_DATE,
	createLoaderSandbox,
	SANDBOX_TIMEOUT_MS,
} from "./sandbox";
import type { AddedMessage, TurnProgress, TurnResult } from "./turn-loop";
import { turnFailure } from "./turn-failure";
import { loopbackEnv } from "./workspace-binding-loopback";
import type { TurnPlan } from "./workspace-plan-types";
import {
	type CodeRunEffects,
	executeTurn,
	type LoopEvent,
} from "./workspace-turn-loop";
import { admittedTurnModel } from "./workspace-turn-models";

type FacetResult = TurnResult | { stopReason: "failed"; error: string };

/**
 * Runs one turn beside the workspace object, so a long model exchange or a
 * heavy sandbox never holds the object's own event loop. Events and binding
 * calls go back to the parent object over RPC.
 */
export class TurnFacet extends DurableObject<WorkspaceEnv> {
	readonly #stop = new AbortController();
	readonly #sandbox = createLoaderSandbox(this.env.LOADER, COMPATIBILITY_DATE);

	/** The parent's Stop: abort the model call and run no further code. */
	cancel() {
		this.#stop.abort(new Error("cancelled by user"));
	}

	/** How long the turn waits for one code run; a test shortens it. */
	protected async codeTimeoutMs(_plan: TurnPlan): Promise<number> {
		return SANDBOX_TIMEOUT_MS;
	}

	/** The model this facet streams from; a test subclass returns a scripted one. */
	protected async modelFor(plan: TurnPlan): Promise<ModelPort> {
		return admittedTurnModel(this.env, plan);
	}

	async run(plan: TurnPlan, objectName: string): Promise<FacetResult> {
		const startedAt = Date.now();
		try {
			const parent = durableObjectStubByName(
				this.env.WORKSPACE,
				this.env,
				objectName,
			) as unknown as {
				appendTurnEvent(
					scope: WorkspaceScope,
					turnId: string,
					event: LoopEvent,
				): Promise<void>;
				saveTurnProgress(
					scope: WorkspaceScope,
					turnId: string,
					progress: TurnProgress,
				): Promise<void>;
				takeQueuedMessages(
					scope: WorkspaceScope,
					turnId: string,
				): Promise<AddedMessage[]>;
				startCodeRun(
					scope: WorkspaceScope,
					turnId: string,
					runId: string,
					supportsImages: boolean,
				): Promise<void>;
				endCodeRun(
					scope: WorkspaceScope,
					turnId: string,
					runId: string,
				): Promise<CodeRunEffects | undefined>;
			};
			return await executeTurn(plan, {
				env: this.env,
				sandbox: this.#sandbox,
				model: await this.modelFor(plan),
				codeRuns: {
					env: (runId) =>
						loopbackEnv(this.ctx.exports.WorkspaceBindingLoopback, {
							objectName,
							scope: plan.scope,
							turnId: plan.turnId,
							runId,
						}),
					start: (runId, supportsImages) =>
						parent.startCodeRun(plan.scope, plan.turnId, runId, supportsImages),
					end: (runId) => parent.endCodeRun(plan.scope, plan.turnId, runId),
					timeoutMs: await this.codeTimeoutMs(plan),
				},
				emit: (event) => parent.appendTurnEvent(plan.scope, plan.turnId, event),
				save: (progress) =>
					parent.saveTurnProgress(plan.scope, plan.turnId, progress),
				takeAdded: () => parent.takeQueuedMessages(plan.scope, plan.turnId),
				signal: this.#stop.signal,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			workspaceLog.warn("Isolated workspace turn did not finish", {
				event: "workspace.turn_facet_failed",
				traceId: plan.turnId,
				workspaceId: plan.scope.workspaceId,
				reason: this.#stop.signal.aborted
					? "cancelled"
					: turnFailure(message).errorKind,
				durationMs: Date.now() - startedAt,
			});
			return { stopReason: "failed", error: message };
		}
	}
}

export async function runIsolated(
	ctx: DurableObjectState,
	plan: TurnPlan,
	signal: AbortSignal,
): Promise<TurnResult> {
	const facet = ctx.facets.get(`turn:${plan.turnId}`, () => ({
		class: ctx.exports.TurnFacet,
	})) as unknown as {
		run: TurnFacet["run"];
		cancel(): Promise<void>;
	};
	signal.throwIfAborted();
	// An AbortSignal cannot cross RPC; Stop reaches the facet as a call.
	const stop = () => {
		facet.cancel().catch(() => {});
	};
	signal.addEventListener("abort", stop, { once: true });
	try {
		const result = await facet.run(plan, tenantStoreName(plan.scope));
		if (result.stopReason === "failed") throw new Error(result.error);
		return result;
	} finally {
		signal.removeEventListener("abort", stop);
		ctx.facets.delete(`turn:${plan.turnId}`);
	}
}
