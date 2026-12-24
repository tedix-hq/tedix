import { DurableObject } from "cloudflare:workers";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { WorkspaceEnv } from "./env";
import { workspaceLog } from "./log";
import type { ModelPort } from "./model";
import { SANDBOX_TIMEOUT_MS } from "./sandbox";
import { createRunnerSandbox } from "./workspace-sandbox-runner";
import type { TurnProgress, TurnResult } from "./turn-loop";
import { turnFailure } from "./turn-failure";
import { loopbackEnv } from "./workspace-binding-loopback";
import type { TurnPlan } from "./workspace-plan-types";
import { executeTurn } from "./workspace-turn-loop";
import { admittedTurnModel } from "./workspace-turn-models";

type FacetResult = TurnResult | { stopReason: "failed"; error: string };
type ProgressBatch = { sequence: number; progress: TurnProgress };

/**
 * Runs one turn beside the workspace object, so a long model exchange or a
 * heavy sandbox never holds the object's own event loop. Events and binding
 * calls go back to the parent object over RPC.
 */
export class TurnFacet extends DurableObject<WorkspaceEnv> {
	readonly #stop = new AbortController();
	readonly #sandbox = createRunnerSandbox(this.env);

	constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
		super(ctx, env);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS transcript_outbox (sequence INTEGER PRIMARY KEY, progress TEXT NOT NULL)",
		);
	}

	/** The parent can recover the last send without starting the model or any tool. */
	stopAndReadPending(): ProgressBatch | null {
		this.cancel();
		const [row] = this.ctx.storage.sql.exec<{
			sequence: number;
			progress: string;
		}>("SELECT sequence, progress FROM transcript_outbox LIMIT 1");
		return row
			? { sequence: row.sequence, progress: JSON.parse(row.progress) }
			: null;
	}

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
			const connect = () =>
				durableObjectStubByName(this.env.WORKSPACE, this.env, objectName);
			let parent = connect();
			let progressSequence = 0;
			return await executeTurn(plan, {
				env: this.env,
				sandbox: this.#sandbox,
				model: await this.modelFor(plan),
				codeRuns: {
					env: (runId, operationId) =>
						loopbackEnv(this.ctx.exports.WorkspaceBindingLoopback, {
							objectName,
							scope: plan.scope,
							turnId: plan.turnId,
							runId,
							operationId,
						}),
					start: (runId, supportsImages) =>
						parent.startCodeRun(plan.scope, plan.turnId, runId, supportsImages),
					end: (runId, operationId) =>
						parent.endCodeRun(plan.scope, plan.turnId, runId, operationId),
					timeoutMs: await this.codeTimeoutMs(plan),
				},
				emit: (event) => parent.appendTurnEvent(plan.scope, plan.turnId, event),
				save: async (progress) => {
					this.#stop.signal.throwIfAborted();
					const sequence = ++progressSequence;
					this.ctx.storage.sql.exec(
						"INSERT INTO transcript_outbox (sequence, progress) VALUES (?, ?)",
						sequence,
						JSON.stringify(progress),
					);
					const save = () =>
						parent.saveTurnProgress(
							plan.scope,
							plan.turnId,
							progress,
							sequence,
						);
					try {
						await save();
					} catch (error) {
						if (!(
							error instanceof Error &&
							"retryable" in error &&
							error.retryable === true
						))
							throw error;
						parent = connect();
						await save();
					}
					this.ctx.storage.sql.exec(
						"DELETE FROM transcript_outbox WHERE sequence = ?",
						sequence,
					);
				},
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

function turnFacet(ctx: DurableObjectState, turnId: string) {
	return ctx.facets.get(`turn:${turnId}`, () => ({
		class: ctx.exports.TurnFacet,
	})) as unknown as {
		run: TurnFacet["run"];
		cancel(): Promise<void>;
		stopAndReadPending(): Promise<ProgressBatch | null>;
	};
}

const outboxKey = (turnId: string) => `turn-facet-outbox:${turnId}`;

export function hasTurnFacet(ctx: DurableObjectState, turnId: string) {
	return ctx.storage.kv.get(outboxKey(turnId)) === true;
}

export function releaseTurnFacet(ctx: DurableObjectState, turnId: string) {
	ctx.facets.delete(`turn:${turnId}`);
	ctx.storage.kv.delete(outboxKey(turnId));
}

export async function recoverFacetProgress(
	ctx: DurableObjectState,
	turnId: string,
	save: (progress: TurnProgress, sequence: number) => void,
) {
	const batch = await turnFacet(ctx, turnId).stopAndReadPending();
	if (batch) save(batch.progress, batch.sequence);
	releaseTurnFacet(ctx, turnId);
}

export async function runIsolated(
	ctx: DurableObjectState,
	plan: TurnPlan,
	signal: AbortSignal,
	save: (progress: TurnProgress, sequence: number) => void,
): Promise<TurnResult> {
	signal.throwIfAborted();
	ctx.storage.kv.put(outboxKey(plan.turnId), true);
	const facet = turnFacet(ctx, plan.turnId);
	// An AbortSignal cannot cross RPC; Stop reaches the facet as a call.
	const stop = () => {
		facet.cancel().catch(() => {});
	};
	signal.addEventListener("abort", stop, { once: true });
	try {
		const result = await facet.run(plan, tenantStoreName(plan.scope));
		if (result.stopReason === "failed") throw new Error(result.error);
		releaseTurnFacet(ctx, plan.turnId);
		return result;
	} catch (error) {
		if (hasTurnFacet(ctx, plan.turnId))
			await recoverFacetProgress(ctx, plan.turnId, save);
		throw error;
	} finally {
		signal.removeEventListener("abort", stop);
	}
}
