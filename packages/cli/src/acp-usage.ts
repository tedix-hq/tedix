import { decodeAcpPromptUsage } from "./acp-session-messages";
import type { AcpTurn } from "./acp-turn";
import type { AgentEvent, AgentTurnTelemetry } from "./agent-adapter";

type UsageSamples = AgentTurnTelemetry["usageSamples"];
type UsageEvent = Extract<AgentEvent, { type: "usage" }>;

export type AcpReadUsage = (turn: AcpTurn) => Promise<UsageSamples>;

export function acpUsageEvents(
	samples: UsageSamples,
	result: Record<string, unknown> | undefined,
	turnId: string,
): UsageEvent[] {
	if (samples?.length)
		return samples.map((sample) => ({
			type: "usage",
			turnId,
			inputTokens: sample.input,
			outputTokens: sample.output,
			cachedInputTokens: sample.cached,
			reasoningTokens: sample.reasoning,
			cacheWriteTokens: sample.cacheWrite,
			model: sample.model,
		}));
	const usage = decodeAcpPromptUsage(result, turnId);
	return usage ? [usage] : [];
}
