import { existsSync } from "node:fs";
import type { SessionRunDeps } from "./session-run-options";
import type { LaneObservation, laneTranscriptReader } from "./lane-telemetry";
import type { AgentTraits } from "./agent-trait-types";
import type { LaneLimitState } from "./lane-limits";

export async function createLaneLimitUsage(
	deps: SessionRunDeps,
	traits: AgentTraits,
	usageLimits: boolean,
	limitState: LaneLimitState,
	transcriptReader: ReturnType<typeof laneTranscriptReader>,
	findTranscript: (key?: string) => string | undefined,
	getNativeId: () => string | undefined,
) {
	const readLimitUsage = async () => {
		if (!usageLimits || !transcriptReader) return;
		const nativeId = getNativeId();
		const path = findTranscript(nativeId ?? deps.sessionKey);
		if (!path || !existsSync(path)) return;
		const { parseLaneTranscript } = await import("./lane-telemetry");
		const parsed = await parseLaneTranscript(path, transcriptReader.harness);
		const expectedSession = traits.transcriptMatchesNativeId
			? (getNativeId() ?? deps.sessionKey)
			: deps.sessionKey;
		if (expectedSession && parsed.sessionKey !== expectedSession) return;
		return {
			turns: parsed.modelTurns,
			tokens:
				(parsed.telemetry.usage?.input ?? 0) +
				(parsed.telemetry.usage?.output ?? 0),
			cachedTokens: parsed.telemetry.usage?.cached ?? 0,
		};
	};
	if (usageLimits && !limitState.transcriptBaseline) {
		limitState.transcriptBaseline = (await readLimitUsage()) ?? {
			turns: 0,
			tokens: 0,
		};
	}
	const updateLimitUsage = async () => {
		const usage = await readLimitUsage();
		if (!usage) return;
		const baseline = limitState.transcriptBaseline!;
		limitState.turns = Math.max(limitState.turns, usage.turns - baseline.turns);
		limitState.tokens = Math.max(
			limitState.tokens,
			usage.tokens - baseline.tokens,
		);
		limitState.cachedTokens = Math.max(
			limitState.cachedTokens ?? 0,
			usage.cachedTokens - (baseline.cachedTokens ?? 0),
		);
		deps.onLimitState?.(limitState);
	};
	deps.onLimitState?.(limitState);
	return updateLimitUsage;
}
