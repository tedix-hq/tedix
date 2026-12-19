/**
 * Live-provider route-eval sweep across candidate Workers AI models.
 *
 * Replays the EXACT production Workers-AI route-planner request (SYSTEM_PROMPT
 * + in-prompt JSON Schema + buildUserPrompt over a realistic org fixture +
 * response_format json_object + the same fence-strip/normalize/zod pipeline)
 * against each candidate model via the Workers AI REST API, and scores:
 *
 *   - schemaOk:  output parsed + passed KernelRouteDecisionSchema
 *   - routeOk:   routeKind matched the scenario expectation
 *   - targetOk:  delegation target matched (when the scenario pins one)
 *   - traps:     the live-failure regression cases (workflow-keyword bait,
 *                verify-question fabrication) scored explicitly
 *
 * This is the way to change the kernel's model: graded suite first,
 * no-regression before a wrangler.jsonc flip.
 *
 * Run with CF_WORKERS_AI_TOKEN and CF_ACCOUNT_ID set in the environment:
 *   bun apps/api/eval/kernel/route-eval-sweep.ts
 *
 * A sweep has a five-minute total budget by default. `--json` emits a
 * prompt-free scorecard with a `nextCursor`; pass that value back through
 * `--cursor` to resume an incomplete sweep without re-running finished cases.
 */

import * as z from "zod";
import { KernelRouteDecisionSchema } from "../../src/rpc/routers/kernel/route-schema";
import { runAttempt } from "./route-eval-attempt";
import { SCENARIOS } from "./route-eval-fixtures";
import {
	type AttemptResult,
	passedAttempt,
	summarizeModel,
} from "./route-eval-scoring";

const ALL_CANDIDATE_MODELS = [
	"@cf/openai/gpt-oss-120b", // comparison baseline
	"@cf/zai-org/glm-5.3",
	"@cf/meta/llama-3.3-70b-instruct-fp8-fast",
	"@cf/meta/llama-3.1-8b-instruct-fast", // cheap baseline
] as const;

const ATTEMPTS_PER_SCENARIO = 2;
const REQUEST_TIMEOUT_MS = 90_000;
const DEFAULT_TOTAL_BUDGET_MS = 300_000;

// Optional substring filter: `--models gpt-oss,llama-3.3` (or SWEEP_MODELS env)
// runs only matching candidates.
function selectCandidateModels(): readonly string[] {
	const raw = argumentValue("--models") ?? process.env.SWEEP_MODELS;
	if (!raw?.trim()) return ALL_CANDIDATE_MODELS;
	const needles = raw
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
	const picked = ALL_CANDIDATE_MODELS.filter((m) =>
		needles.some((n) => m.toLowerCase().includes(n)),
	);
	if (picked.length === 0) {
		console.error(
			`--models "${raw}" matched no candidates; running the full list.`,
		);
		return ALL_CANDIDATE_MODELS;
	}
	return picked;
}

type SweepCursor = {
	modelIndex: number;
	scenarioIndex: number;
	attemptIndex: number;
};

function argumentValue(name: string): string | undefined {
	const index = process.argv.indexOf(name);
	return index >= 0 ? process.argv[index + 1] : undefined;
}

function parsePositiveInteger(
	raw: string | undefined,
	fallback: number,
): number {
	if (!raw) return fallback;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function parseCursor(raw: string | undefined): SweepCursor {
	if (!raw) return { modelIndex: 0, scenarioIndex: 0, attemptIndex: 0 };
	const values = raw.split(":").map(Number);
	if (
		values.length !== 3 ||
		values.some((value) => !Number.isSafeInteger(value) || value < 0)
	) {
		throw new Error(
			`Invalid --cursor ${JSON.stringify(raw)}; expected model:scenario:attempt`,
		);
	}
	return {
		modelIndex: values[0]!,
		scenarioIndex: values[1]!,
		attemptIndex: values[2]!,
	};
}

function cursorText(cursor: SweepCursor): string {
	return `${cursor.modelIndex}:${cursor.scenarioIndex}:${cursor.attemptIndex}`;
}

async function main() {
	const candidateModels = selectCandidateModels();
	const accountId = process.env.CF_ACCOUNT_ID?.trim();
	if (!accountId) {
		throw new Error(
			"route-eval-sweep requires CF_ACCOUNT_ID naming the Cloudflare account that runs Workers AI. Set it in the environment before running the sweep.",
		);
	}
	const apiToken = process.env.CF_WORKERS_AI_TOKEN?.trim();
	if (!apiToken) {
		console.error("CF_WORKERS_AI_TOKEN missing — set it in the environment.");
		process.exit(1);
	}
	const credentials = { accountId, apiToken };
	const jsonSchema = z.toJSONSchema(KernelRouteDecisionSchema);
	const failures: string[] = [];
	const resultsByModel = new Map<string, AttemptResult[]>();
	const json = process.argv.includes("--json");
	const totalBudgetMs = parsePositiveInteger(
		argumentValue("--max-total-ms"),
		DEFAULT_TOTAL_BUDGET_MS,
	);
	const startedAt = Date.now();
	let cursor = parseCursor(argumentValue("--cursor"));
	let complete = true;
	const report = (line: string) => {
		if (!json) console.log(line);
	};

	for (
		let modelIndex = cursor.modelIndex;
		modelIndex < candidateModels.length;
		modelIndex++
	) {
		const model = candidateModels[modelIndex]!;
		report(`\n── ${model} ──`);
		const results: AttemptResult[] = [];
		resultsByModel.set(model, results);
		for (
			let scenarioIndex =
				modelIndex === cursor.modelIndex ? cursor.scenarioIndex : 0;
			scenarioIndex < SCENARIOS.length;
			scenarioIndex++
		) {
			const scenario = SCENARIOS[scenarioIndex]!;
			for (
				let attempt =
					modelIndex === cursor.modelIndex &&
					scenarioIndex === cursor.scenarioIndex
						? cursor.attemptIndex
						: 0;
				attempt < ATTEMPTS_PER_SCENARIO;
				attempt++
			) {
				const remainingMs = totalBudgetMs - (Date.now() - startedAt);
				if (remainingMs <= 0) {
					complete = false;
					cursor = { modelIndex, scenarioIndex, attemptIndex: attempt };
					break;
				}
				const result = await runAttempt(
					credentials,
					model,
					scenario,
					jsonSchema,
					Math.min(REQUEST_TIMEOUT_MS, remainingMs),
				);
				results.push(result);
				const verdictBits = [
					result.schemaOk ? "schema✓" : "schema✗",
					result.routeOk ? "route✓" : `route✗(${result.routeKind})`,
					...(result.targetOk === null
						? []
						: [result.targetOk ? "target✓" : "target✗"]),
					...(result.checkOk === null
						? []
						: [result.checkOk ? "check✓" : "check✗"]),
				];
				report(
					`  ${scenario.id} #${attempt + 1}: ${verdictBits.join(" ")} ${result.latencyMs}ms`,
				);
				if (!passedAttempt(result)) {
					failures.push(
						`${model} ${scenario.id}#${attempt + 1}: ${verdictBits.join(" ")}`,
					);
				}
			}
			if (!complete) break;
		}
		if (!complete) break;
		cursor = { modelIndex: modelIndex + 1, scenarioIndex: 0, attemptIndex: 0 };
	}

	const summary = [...resultsByModel.entries()]
		.filter(([, results]) => results.length > 0)
		.map(([model, results]) => summarizeModel(model, results));
	const scorecard = {
		v: 1,
		complete,
		elapsedMs: Date.now() - startedAt,
		totalBudgetMs,
		nextCursor: complete ? null : cursorText(cursor),
		models: summary,
		failures,
		results: [...resultsByModel.entries()].flatMap(([model, results]) =>
			results.map((result) => ({ model, ...result })),
		),
	};
	if (json) {
		console.log(JSON.stringify(scorecard));
	} else {
		console.log("\n== SWEEP SUMMARY ==");
		console.table(summary);
		if (failures.length > 0) {
			console.log("\n== FAILURES ==");
			for (const failure of failures) console.log(`  ${failure}`);
		}
		if (!complete) {
			console.log(
				`\n== BUDGET EXHAUSTED == resume with --cursor ${cursorText(cursor)}`,
			);
		}
	}
}

await main();
