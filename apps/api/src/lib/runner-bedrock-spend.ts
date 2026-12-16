/**
 * The Bedrock part of the runner usage `get_agent_usage` reports, for the
 * provider key spend read. The key spend ledger only holds calls Tedix priced
 * from an AI Gateway log, its relay or CloudWatch; a coding agent that calls
 * Bedrock with credentials on its own host leaves only its Attempt telemetry.
 */

type UsageGroup = {
	bucket: string;
	model: string | null;
	runs: number;
	costUsd: number | null;
	input: number | null;
	output: number | null;
};

/** `amazon-bedrock/<model>`, also behind a harness prefix such as `opencode/`. */
export function isRunnerBedrockModel(model: string | null | undefined) {
	return /(^|\/)amazon-bedrock\//.test(model ?? "");
}

export const RUNNER_BEDROCK_EXCLUDES = [
	"The providers list holds calls Tedix priced from the AI Gateway ledger, its relay or CloudWatch. It leaves out Bedrock calls a runner made with credentials on its own host: those only have Attempt telemetry, shown in runnerBedrock.",
	"runnerBedrock uses the same Attempt usage as get_agent_usage, so its daily figures match that tool for the same UTC day. Attempts routed to key/aws-bedrock that settled with a ledger row are in both lists: do not add the two.",
] as const;

export function summarizeRunnerBedrock(groups: UsageGroup[]) {
	const daily = new Map<string, { costUsd: number; calls: number }>();
	const models = new Map<
		string,
		{ costUsd: number; calls: number; tokens: number }
	>();
	let costUsd = 0;
	let calls = 0;
	let unpricedCalls = 0;
	let tokens = 0;
	for (const group of groups) {
		if (!isRunnerBedrockModel(group.model)) continue;
		const cost = group.costUsd ?? 0;
		const groupTokens = (group.input ?? 0) + (group.output ?? 0);
		calls += group.runs;
		costUsd += cost;
		tokens += groupTokens;
		if (group.costUsd === null) unpricedCalls += group.runs;
		const day = group.bucket.slice(0, 10);
		const d = daily.get(day) ?? { costUsd: 0, calls: 0 };
		d.costUsd += cost;
		d.calls += group.runs;
		daily.set(day, d);
		const model = group.model!;
		const m = models.get(model) ?? { costUsd: 0, calls: 0, tokens: 0 };
		m.costUsd += cost;
		m.calls += group.runs;
		m.tokens += groupTokens;
		models.set(model, m);
	}
	return {
		costUsd,
		calls,
		unpricedCalls,
		tokens,
		daily: [...daily]
			.map(([day, v]) => ({ day, ...v }))
			.sort((a, b) => a.day.localeCompare(b.day)),
		models: [...models]
			.map(([model, v]) => ({ model, ...v }))
			.sort((a, b) => b.costUsd - a.costUsd),
	};
}
