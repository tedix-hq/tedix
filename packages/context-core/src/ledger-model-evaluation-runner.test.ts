import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vite-plus/test";
vi.mock("node:fs/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:fs/promises")>()),
}));
import { createCliEvaluationCaller } from "../scripts/ledger-qualification-cli-caller";
import type { EvaluationCaller } from "../scripts/ledger-qualification-contract";
import { runLedgerQualification } from "../scripts/ledger-qualification-runner";
import {
	getLedgerEvaluationCase,
	hashLedgerEvaluationCase,
} from "./ledger-model-evaluation";

it("bounds paid calls, records receipts before dispatch, resumes without rebilling, and pairs models", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ledger-qualification-"));
	const ids: string[] = [];
	let active = 0,
		peak = 0;
	const call: EvaluationCaller = async (input) => {
		const files = await readdir(directory);
		const saved = await Promise.all(
			files
				.filter((file) => file.endsWith(".json"))
				.map(async (file) => {
					const text = await readFile(join(directory, file), "utf8");
					// The other worker may still be writing its own reservation.
					return text.includes(input.evaluationId) ? JSON.parse(text) : null;
				}),
		);
		expect(
			saved.some(
				(row) =>
					row?.evaluationId === input.evaluationId && row.state === "started",
			),
		).toBe(true);
		expect(ids).not.toContain(input.evaluationId);
		ids.push(input.evaluationId);
		active++;
		peak = Math.max(peak, active);
		await new Promise((resolve) => setTimeout(resolve, 1));
		active--;
		return {
			...input,
			...(await hashLedgerEvaluationCase(
				getLedgerEvaluationCase(
					input.surface,
					input.caseId,
					input.promptVariant,
				)!,
			)),
			status: "completed",
			output: null,
		};
	};
	try {
		const first = await runLedgerQualification(directory, call, undefined, 12);
		expect(first.dispatched).toBe(12);
		expect(ids).toHaveLength(12);
		expect(peak).toBeLessThanOrEqual(2);
		expect(first.records.slice(0, 6).map((row) => row.job.modelRef)).toContain(
			"azure-openai/gpt-6.1-sol",
		);
		expect(first.groups.every((row) => !row.qualified)).toBe(true);
		const second = await runLedgerQualification(directory, call, undefined, 12);
		expect(second.dispatched).toBe(12);
		expect(ids).toHaveLength(24);
		expect(second.records.some((row) => row.job.repetition !== 0)).toBe(false);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

it("captures the raw MCP response and rejects conflicting result copies", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ledger-cli-response-"));
	const input = {
		evaluationId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
		modelRef: "azure-openai/gpt-6.1-sol",
		surface: "status",
		caseId: "example",
		promptVariant: "production",
	} as const;
	const result = {
		...input,
		systemHash: "system",
		inputHash: "input",
		status: "completed",
		output: "example",
		error: null,
		providerRequestId: null,
		latencyMs: 1,
		usage: {
			inputTokens: null,
			outputTokens: null,
			totalTokens: null,
			cachedInputTokens: null,
			reasoningTokens: null,
		},
	};
	const response = (textResult: typeof result) =>
		JSON.stringify({
			structuredContent: result,
			content: [{ type: "text", text: JSON.stringify(textResult) }],
		});
	const call = createCliEvaluationCaller(
		"org_example",
		"example__evaluate_ledger_model",
		async () => response(result),
		directory,
	);
	const conflicting = createCliEvaluationCaller(
		"org_example",
		"example__evaluate_ledger_model",
		async () => response({ ...result, output: "conflicting" }),
	);
	try {
		await expect(call(input)).resolves.toEqual(result);
		expect(
			await readFile(
				join(directory, `${input.evaluationId}.mcp-response.json`),
				"utf8",
			),
		).toBe(response(result));
		await expect(conflicting(input)).rejects.toThrow("did not complete");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

it("retains bounded redacted CLI diagnostics and pauses unknown failures without claiming denial", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ledger-cli-failure-"));
	let calls = 0;
	const call = createCliEvaluationCaller(
		"org_example",
		"example__evaluate_ledger_model",
		async () => {
			calls++;
			throw Object.assign(new Error("do not persist the full command"), {
				code: 1,
				signal: "SIGTERM",
				killed: true,
				stderr: `Connection closed\nAuthorization: Bearer sensitive-fake-token\n${"x".repeat(4000)}`,
				stdout: "",
				cliElapsedMs: 35010,
			});
		},
	);
	try {
		await expect(
			runLedgerQualification(directory, call, undefined, 1),
		).rejects.toThrow("did not complete");
		const saved = JSON.parse(
			await readFile(join(directory, (await readdir(directory))[0]!), "utf8"),
		);
		expect(saved).toMatchObject({
			state: "completed",
			interrupted: true,
			grade: { passed: false },
			cliFailure: {
				kind: "indeterminate",
				exitCode: 1,
				signal: "SIGTERM",
				killed: true,
				timedOut: null,
				configuredTimeoutMs: 35000,
				elapsedMs: 35010,
			},
		});
		expect(saved.denied).not.toBe(true);
		expect(saved.cliFailure.stderr.length).toBeLessThanOrEqual(2000);
		expect(JSON.stringify(saved)).not.toContain("sensitive-fake-token");
		await expect(
			runLedgerQualification(directory, call, undefined, 1),
		).rejects.toThrow("indeterminate CLI failure");
		expect(calls).toBe(1);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
