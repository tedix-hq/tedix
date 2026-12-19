import {
	buildUserPrompt,
	SYSTEM_PROMPT,
} from "../../src/rpc/routers/kernel/route-prompt";
import { buildScenarioContext, type Scenario } from "./route-eval-fixtures";
import { type AttemptResult, scoreDecision } from "./route-eval-scoring";

const MAX_OUTPUT_TOKENS = 3000;

export async function runAttempt(
	credentials: { accountId: string; apiToken: string },
	model: string,
	scenario: Scenario,
	jsonSchema: unknown,
	timeoutMs: number,
): Promise<AttemptResult> {
	const context = buildScenarioContext(scenario);
	const body = {
		model,
		messages: [
			{
				role: "system",
				content: `${SYSTEM_PROMPT}\n\nRespond with ONLY a single JSON object (no prose, no markdown fences) conforming to this JSON Schema:\n${JSON.stringify(jsonSchema)}`,
			},
			{ role: "user", content: buildUserPrompt(scenario.content, context) },
		],
		response_format: { type: "json_object" },
		max_tokens: MAX_OUTPUT_TOKENS,
	};
	const started = Date.now();
	const resultContext = {
		scenarioId: scenario.id,
		trap: scenario.trap ?? false,
	};
	let outputTokens: number | null = null;
	try {
		const response = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${credentials.accountId}/ai/v1/chat/completions`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${credentials.apiToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			},
		);
		const latencyMs = Date.now() - started;
		if (!response.ok) {
			const detail = await response.text().catch(() => "");
			console.error(
				`    ${scenario.id}: HTTP ${response.status} ${detail.slice(0, 120)}`,
			);
			return {
				...resultContext,
				...scoreDecision(scenario, null),
				latencyMs,
				outputTokens: null,
			};
		}
		const data = (await response.json()) as {
			choices?: Array<{ message?: { content?: string | null } }>;
			usage?: { completion_tokens?: number };
		};
		outputTokens = data.usage?.completion_tokens ?? null;
		return {
			...resultContext,
			...scoreDecision(scenario, data.choices?.[0]?.message?.content ?? ""),
			latencyMs,
			outputTokens,
		};
	} catch (error) {
		const routeKind = `error:${error instanceof Error ? error.name : "unknown"}`;
		return {
			...resultContext,
			...scoreDecision(scenario, null, routeKind),
			latencyMs: Date.now() - started,
			outputTokens,
		};
	}
}
