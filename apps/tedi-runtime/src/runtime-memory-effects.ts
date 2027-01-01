import type { BridgeTurnInput } from "./bridge-turn-input";
import { logTediSourceFailure } from "./context-failure-log";
import { createTurnLearningTelemetry } from "./learning-telemetry";
import {
	planTurnMemoryEffects,
	refusedApprovalKey,
	type TurnMemoryEffectsInput,
} from "./runtime-memory-effect-plan";
import type { RuntimeMemoryHost } from "./runtime-memory";

/**
 * All post-turn learning (brain bridge and daily log) goes through this
 * dispatcher, which applies only the effects allowed by the planner. Replay
 * entry points still guard their own writes. Ledger mirroring and session
 * compaction have separate dispatch paths.
 */
export async function dispatchTurnMemoryEffects(
	this: RuntimeMemoryHost,
	input: TurnMemoryEffectsInput,
): Promise<void> {
	// A refused request is not a wish to remember.
	if (await this.ctx.storage.get(refusedApprovalKey(input.runId))) {
		createTurnLearningTelemetry(input).finish("skipped", "approval_refused");
		return;
	}
	const plan = planTurnMemoryEffects(this, input);
	if ("skipReason" in plan) {
		createTurnLearningTelemetry(input).finish("skipped", plan.skipReason);
		return;
	}

	const { payload, awaitBridge, dailyLog } = plan;
	if (this.runtimeAdmission()) {
		await this.acceptRuntimeTurn(
			`${payload.runId}:memory`,
			payload.sessionKey,
			{
				kind: "memory_effects",
				payload,
			},
		);
		const memoryKey = `runtime-admission-memory:${payload.runId}`;
		const prior = await this.ctx.storage.get<{
			stage: string;
			payload: BridgeTurnInput;
		}>(memoryKey);
		if (prior && JSON.stringify(prior.payload) !== JSON.stringify(payload))
			throw new Error("Original memory operation changed");
		if (!prior)
			await this.ctx.storage.put(memoryKey, { stage: "accepted", payload });
	}
	if (awaitBridge) {
		try {
			await this.onBridgeTurn(payload);
		} catch (e) {
			logTediSourceFailure("brain_bridge", "execute", e);
		}
	} else {
		void this.queue("onBridgeTurn", payload, {
			retry: { maxAttempts: 3 },
		}).catch((e) => logTediSourceFailure("brain_bridge", "queue", e));
	}
	if (dailyLog) {
		this.enqueueDailyLogPair(payload.user, payload.assistant);
	}
}
