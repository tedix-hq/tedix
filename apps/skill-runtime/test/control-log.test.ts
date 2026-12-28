import { expect, spyOn, test } from "bun:test";
import { contentFreeException } from "@tedix/worker-kit/content-free-exception";
import {
	logControlFailure,
	logEvidenceFailure,
	logEvidenceJudgeSummary,
	logFactoryEvidenceRetry,
	logFactoryFailure,
	logRuntimeFailure,
	logSkillRuntimeWarning,
} from "../src/control-log";

test("runtime warnings omit the raw caught exception", () => {
	using warn = spyOn(console, "warn").mockImplementation(() => {});

	logSkillRuntimeWarning("reason.exchange_seal_failed", {
		runId: "run-123",
		caught: new TypeError("provider-token-secret"),
	});

	expect(warn.mock.calls).toEqual([
		[expect.objectContaining({ failure: { name: "TypeError" } })],
	]);
	expect(JSON.stringify(warn.mock.calls)).not.toMatch(/caught|secret|stack/i);
});

test("evidence diagnostics redact source content and report judge outages at error level", () => {
	using warn = spyOn(console, "warn").mockImplementation(() => {});
	using error = spyOn(console, "error").mockImplementation(() => {});
	const failure = new TypeError(
		"provider-token-secret https://private.example",
		{
			cause: new RangeError("claim-secret"),
		},
	);

	logEvidenceFailure("evidence.scrape_failed", failure, "run-123");
	logEvidenceJudgeSummary("evidence.entailment_judge_dead", {
		runId: "run-123",
		judge: "cto.run_tedi_turn",
		promptVersion: "v2-span",
		stats: {
			requested: 2,
			resolved: 0,
			recoveredByRetry: 0,
			recoveredByItemFallback: 0,
			unavailable: 2,
			spanRejected: 0,
			spanRepaired: 0,
		},
		failures: [contentFreeException(failure)],
	});

	const redactedFailure = { name: "TypeError", cause: { name: "RangeError" } };
	expect(warn.mock.calls).toEqual([
		[expect.objectContaining({ failure: redactedFailure })],
	]);
	expect(error.mock.calls).toEqual([
		[
			expect.objectContaining({
				event: "evidence.entailment_judge_dead",
				requested: 2,
				unavailable: 2,
				failures: [redactedFailure],
			}),
		],
	]);
	expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toMatch(
		/secret|private\.example|stack/i,
	);
});

test("workflow failures preserve cause and aggregate types without leaking exception names or content", () => {
	using error = spyOn(console, "error").mockImplementation(() => {});
	const cause = new Error("credential-secret");
	cause.name = "untrusted-name-secret";

	logControlFailure("event", new TypeError("payload-secret", { cause }));
	logRuntimeFailure(
		"workflow.reconciliation_row.failed",
		new AggregateError([new RangeError("provider-secret")], "request-secret"),
	);

	expect(error.mock.calls).toEqual([
		[
			expect.objectContaining({
				failure: { name: "TypeError", cause: { name: "Error" } },
			}),
		],
		[
			expect.objectContaining({
				failure: { name: "AggregateError", errors: [{ name: "RangeError" }] },
			}),
		],
	]);
	expect(JSON.stringify(error.mock.calls)).not.toMatch(/secret|stack/i);
});

test("factory diagnostics distinguish retries from terminal failures without exposing skill content", () => {
	using warn = spyOn(console, "warn").mockImplementation(() => {});
	using error = spyOn(console, "error").mockImplementation(() => {});
	const failure = new TypeError("skill-source-secret");

	logFactoryEvidenceRetry("failed", failure, {
		runId: "run-123",
		executionEpoch: 2,
		attempt: 3,
	});
	logFactoryFailure(failure, "run-123");

	expect(warn.mock.calls).toEqual([
		[
			expect.objectContaining({
				event: "factory.evidence_retry",
				runId: "run-123",
				executionEpoch: 2,
				attempt: 3,
				failure: { name: "TypeError" },
			}),
		],
	]);
	expect(error.mock.calls).toEqual([
		[
			expect.objectContaining({
				event: "factory.failed",
				runId: "run-123",
				failure: { name: "TypeError" },
			}),
		],
	]);
	expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toMatch(
		/secret|stack/i,
	);
});
