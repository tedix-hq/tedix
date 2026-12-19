import { describe, expect, it } from "vite-plus/test";
import {
	extractTechnicalReport,
	hasDelegatedOutput,
	stripSyntheticMarkers,
} from "./delegated-output";
import { classifyDelegatedStop } from "./delegated-stop";
import { delegatedStopFromSummary } from "./delegated-stop-summary";
import { parseDelegationBlocker } from "./delegation-blocker";
import { declaredDelegationOutcome } from "./delegation-outcome";
import {
	delegationVerifyCommand,
	hasVerificationOutput,
} from "./delegation-verification";

// A real stopped-turn shape: 17 steps, zero assistant text, and only
// the runtime's early-stop notice as the "final message".
const INCIDENT_MARKER =
	"[Turn stopped early: per-turn cumulative input-token ceiling reached (750642/750000 input tokens over 17 steps). Partial results above; remaining work was not attempted.]";
const STEP_MARKER =
	"[Turn stopped early: per-turn provider-call ceiling reached (10/10 steps). Partial results above; remaining work was not attempted.]";
const VERIFY = `tedix -w tedix work approval-list --input '{"limit":5}'`;
// The report shape seen live: the forced final report said "Accomplished
// nothing yet" and quoted `repository_not_configured`.
const INCIDENT_REPORT =
	"Accomplished nothing yet. What happened: `open_computer({ repository: true })` returned `repository_not_configured` for the lease. Next step: retry `browser_markdown` with the Reddit URL, or use `tedix_mcp_code` to read the sheet.";
const DECLARED_REPORT =
	"Blocked (missing_repository): no repository is connected for this worker yet.\n\n[technical-report]\nopen_computer({ repository: true }) → repository_not_configured; configure repoConfig.repoUrl.\n[/technical-report]";

const classify = (
	assistantText: string | null,
	structuredStopReason: string | null = null,
	verifyCommand?: string,
) =>
	classifyDelegatedStop({ assistantText, structuredStopReason, verifyCommand });

describe("stripSyntheticMarkers / hasDelegatedOutput", () => {
	it("strips every runtime and kernel marker and keeps what the tedi wrote", () => {
		expect(
			stripSyntheticMarkers(
				`[partial-result]\nstopReason=context_ceiling; continuation and fresh verification are required.\n\nFound 3 failing tests.\n[assistant result truncated]\n${INCIDENT_MARKER}`,
			),
		).toBe("Found 3 failing tests.");
		expect(hasDelegatedOutput("empty_assistant_message")).toBe(false);
		expect(hasDelegatedOutput(`Done.\n${STEP_MARKER}`)).toBe(true);
	});
});

describe("classifyDelegatedStop — runtime stops", () => {
	it("is failed when only the marker remains and partial when the tedi wrote a report", () => {
		const stopped = {
			stopReason: "context_ceiling",
			detail:
				"Stopped after 17 steps: per-turn cumulative input-token ceiling reached",
			steps: 17,
		};
		expect(classify(INCIDENT_MARKER, "context_ceiling")).toEqual({
			...stopped,
			outcome: "failed",
			output: "",
		});
		expect(
			classify(
				`Inspected the failing build; the root cause is a missing migration.\n\n${INCIDENT_MARKER}`,
				"context_ceiling",
			),
		).toEqual({
			...stopped,
			outcome: "partial",
			output:
				"Inspected the failing build; the root cause is a missing migration.",
		});
	});

	it("a structured stop with a text report and no marker is partial", () => {
		expect(
			classify("Partial findings: two of five checks passed.", "step_ceiling"),
		).toMatchObject({
			outcome: "partial",
			stopReason: "step_ceiling",
			detail: "Stopped early: per-turn provider-call ceiling reached",
		});
	});

	it("'Partial result:' prefixed text is a reported partial", () => {
		expect(
			classify("Partial result: live verification timed out."),
		).toMatchObject({
			outcome: "partial",
			stopReason: "reported_partial",
			output: "Partial result: live verification timed out.",
		});
	});
});

describe("classifyDelegatedStop — verify command", () => {
	it("downgrades a success report with no Verification output section to partial", () => {
		expect(
			classify(
				"Outcome: succeeded\nFixed the approval inbox join; repo_commit 0123456789abcdef0123456789abcdef01234567.",
				null,
				VERIFY,
			),
		).toMatchObject({
			outcome: "partial",
			stopReason: "verification_missing",
			detail: `verification output missing (required: ${VERIFY})`,
		});
	});

	it("lets a success report stand when it quotes the verification output", () => {
		expect(
			classify(
				`Outcome: succeeded\nRe-ran the reproduction.\n\n**Verification output:**\n\`\`\`\n{ "items": [ 5 rows ] }\n\`\`\``,
				null,
				VERIFY,
			),
		).toBeNull();
	});

	it("keeps a runtime stop's own classification ahead of the verification rule", () => {
		expect(
			classify(
				`Two of five checks passed.\n${STEP_MARKER}`,
				"step_ceiling",
				VERIFY,
			),
		).toMatchObject({ outcome: "partial", stopReason: "step_ceiling" });
	});

	it("a success report with nothing written at all is failed, not partial", () => {
		expect(classify("", null, VERIFY)).toMatchObject({
			outcome: "failed",
			stopReason: "verification_missing",
		});
	});

	it.each([
		"**Verification output:**\nok",
		// A child asked to report in numbered steps writes an ordered-list
		// heading; delegated run 32a80751 was misread as unverified for it.
		"4. Verification output:\nok",
		"1) **Verification output:**\nok",
	])("detects the heading at a line start: %s", (text) => {
		expect(hasVerificationOutput(text)).toBe(true);
	});

	it("does not detect the heading mid-sentence", () => {
		expect(
			hasVerificationOutput("I skipped the verification output: none."),
		).toBe(false);
	});

	it("reads the verify command off a run's delegationWorkOrder metadata only", () => {
		expect(
			delegationVerifyCommand({
				delegationWorkOrder: { verifyCommand: "  bun run test:run  " },
			}),
		).toBe("bun run test:run");
		expect(delegationVerifyCommand({ verifyCommand: "bun run test:run" })).toBe(
			null,
		);
		expect(
			delegationVerifyCommand({ delegationWorkOrder: { verifyCommand: 42 } }),
		).toBe(null);
	});
});

describe("delegatedStopFromSummary", () => {
	it("downgrades a persisted marker-only partial to failed on read", () => {
		expect(
			delegatedStopFromSummary({
				childRunStatus: "partial",
				childRunStopReason: "step_ceiling",
				childRunPreview: STEP_MARKER,
			}),
		).toMatchObject({
			outcome: "failed",
			stopReason: "step_ceiling",
			detail: "Stopped after 10 steps: per-turn provider-call ceiling reached",
		});
	});

	it("keeps a persisted partial whose preview carries real output", () => {
		expect(
			delegatedStopFromSummary({
				childRunStatus: "partial",
				childRunStopReason: "step_ceiling",
				childRunStopDetail: "Stopped after 10 steps: provider-call ceiling",
				childRunPreview: "Two of five checks passed.",
			}),
		).toMatchObject({
			outcome: "partial",
			detail: "Stopped after 10 steps: provider-call ceiling",
		});
	});

	it("keeps a persisted verification_missing partial", () => {
		expect(
			delegatedStopFromSummary({
				childRunStatus: "partial",
				childRunStopReason: "verification_missing",
				childRunStopDetail: `verification output missing (required: ${VERIFY})`,
				childRunPreview: "Outcome: succeeded — fixed it.",
			}),
		).toMatchObject({
			outcome: "partial",
			stopReason: "verification_missing",
			detail: `verification output missing (required: ${VERIFY})`,
		});
	});

	it("recovers a persisted blocker when the preview was clamped past the Blocked line", () => {
		expect(
			delegatedStopFromSummary({
				childRunStatus: "failed",
				childRunStopReason: "blocked",
				childRunStopDetail: "no repository is connected for this worker yet.",
				childRunPreview: "…ted for this worker yet.",
				childRunBlocker: {
					kind: "missing_repository",
					detail: "no repository is connected for this worker yet.",
					source: "declared",
				},
			}),
		).toMatchObject({
			outcome: "failed",
			stopReason: "blocked",
			blocker: { kind: "missing_repository" },
		});
	});
});

describe("declaredDelegationOutcome", () => {
	it.each(["succeeded", "failed", "needs_follow_up"] as const)(
		"decodes the exact leading %s declaration",
		(outcome) => {
			expect(declaredDelegationOutcome(`Outcome: ${outcome}\n\nDetails.`)).toBe(
				outcome,
			);
		},
	);
	it.each([
		null,
		"Outcome: unknown",
		"Outcome: succeeded with caveats",
		"The log says Outcome: failed",
		"```\nOutcome: succeeded\n```",
		"Report\nOutcome: failed",
	])("does not infer an outcome from %s", (text) => {
		expect(declaredDelegationOutcome(text)).toBeNull();
	});
});

describe("classifyDelegatedStop — refusal", () => {
	it.each([
		"Outcome: blocked",
		"🔴 Blocked fail-closed: admission was refused.",
		"403 FORBIDDEN: execution denied.",
	])("preserves %s as a task failure with its output", (text) => {
		expect(classify(text)).toMatchObject({
			outcome: "failed",
			stopReason: "reported_refusal",
			output: text,
		});
	});

	it.each([
		"The request is complete.\nBlocked requests require authorization.",
		"403 Forbidden means the authenticated caller lacks permission. Request the correct role.",
		"Blocked tasks remain visible on the work board until their dependency is resolved.",
	])("keeps an ordinary answer out of refusal classification: %s", (text) => {
		expect(classify(text)).toBeNull();
	});
});

describe("blocked delegations", () => {
	it("reads the declared Blocked line as data and keeps the technical part out of the output", () => {
		expect(
			parseDelegationBlocker(stripSyntheticMarkers(DECLARED_REPORT)),
		).toEqual({
			kind: "missing_repository",
			detail: "no repository is connected for this worker yet.",
			source: "declared",
		});
		expect(stripSyntheticMarkers(DECLARED_REPORT)).toBe(
			"Blocked (missing_repository): no repository is connected for this worker yet.",
		);
		expect(extractTechnicalReport(DECLARED_REPORT)).toBe(
			"open_computer({ repository: true }) → repository_not_configured; configure repoConfig.repoUrl.",
		);
	});

	it("needs a no-progress phrase before reading an access or capability error as a blocker", () => {
		expect(
			parseDelegationBlocker(
				"Could not start: work.list_work_items is unavailable or unauthorized for this tedi.",
			),
		).toMatchObject({ kind: "missing_access", source: "inferred" });
		expect(
			parseDelegationBlocker(
				"Done. One note: the sandbox reported permission denied on a scratch file I did not need.",
			),
		).toBeNull();
		expect(parseDelegationBlocker("Blocked: the road.")).toBeNull();
		expect(
			parseDelegationBlocker(
				"Context: a previous run was Blocked (transient): x",
			),
		).toBeNull();
	});

	it("classifies a declared blocker as a failed stop with the blocker attached, even next to a ceiling marker", () => {
		expect(classify(`${DECLARED_REPORT}\n\n${STEP_MARKER}`)).toMatchObject({
			outcome: "failed",
			stopReason: "blocked",
			detail: "no repository is connected for this worker yet.",
			steps: 10,
			blocker: { kind: "missing_repository", source: "declared" },
		});
	});

	it("classifies the incident report as blocked instead of a clean completion", () => {
		expect(classify(INCIDENT_REPORT)).toMatchObject({
			outcome: "failed",
			stopReason: "blocked",
		});
	});
});
