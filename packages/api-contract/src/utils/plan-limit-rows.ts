import type { RunnerPlanUsage } from "../schemas/runner-plan-usage";
import { agentHarnessName } from "./agent-harness-name";

/** Plans that always have a row, with every key their readings arrive under. */
const PLANS = [
	["Codex", "codex"],
	["Claude Max", "claude-code", "claude"],
	["Antigravity", "antigravity"],
	["OpenCode", "opencode"],
	["Devin", "devin"],
	["Azure credits", "azure-openai", "azure"],
	["Google credits", "google", "vertex-ai"],
	["Cloudflare credits", "cloudflare", "workers-ai"],
	["Tedix credits", "tedix-credits"],
] as const;

const KNOWN_KEYS = new Set<string>(PLANS.flatMap(([, ...keys]) => keys));

export interface PlanLimitRow {
	key: string;
	name: string;
	/** The newest reading under any of the plan's keys. */
	reading: RunnerPlanUsage | null;
}

/** The plan rows of Usage > Limits, for the page and for agents that read it. */
export function planLimitRows(
	limits: Record<string, RunnerPlanUsage>,
): PlanLimitRow[] {
	return [
		...PLANS.map(([name, ...keys]) => ({
			key: keys[0] as string,
			name: name as string,
			reading:
				keys
					.flatMap((key) => limits[key] ?? [])
					.sort((a, b) => b.observedAt - a.observedAt)[0] ?? null,
		})),
		...Object.entries(limits)
			.filter(([key]) => !KNOWN_KEYS.has(key))
			.map(([key, reading]) => ({
				key,
				name: reading.label ?? agentHarnessName(key),
				reading,
			})),
	];
}
