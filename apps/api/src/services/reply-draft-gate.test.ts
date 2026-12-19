import type { AgentReplyDeliveryGatePolicy } from "@tedix/api-contract/schemas/agent-reply-delivery-gate";
import { describe, expect, it, vi } from "vite-plus/test";
import { evaluateReplyDraftGate } from "./reply-draft-gate";
import { scoreReplyDraftGate } from "./reply-draft-gate-score";
import { guardReplyDraft } from "./reply-draft-risk";

const GATE: AgentReplyDeliveryGatePolicy = {
	model: "@cf/cloudflare/clef-flash",
	questions: [
		{
			id: "reversible_step",
			instructions: "Reversible?",
			autoWhen: { gte: 0.8 },
		},
		{ id: "needs_human", instructions: "Needs human?", autoWhen: { lte: 0.3 } },
	],
};

function env(run: (...args: unknown[]) => Promise<unknown>) {
	return { AI: { run: vi.fn(run) } } as unknown as Parameters<
		typeof evaluateReplyDraftGate
	>[0];
}

describe("scoreReplyDraftGate", () => {
	it.each([
		[{ reversible_step: 0.8, needs_human: 0.3 }, "pass", [true, true]],
		[{ reversible_step: 0.79, needs_human: 0.3 }, "fail", [false, true]],
		[{ reversible_step: 0.9 }, "fail", [true, false]],
	])("scores %o as %s at the thresholds", (labels, status, passes) => {
		const result = scoreReplyDraftGate(GATE, labels);
		expect(result.status).toBe(status);
		expect(result.checks.map((check) => check.pass)).toEqual(passes);
	});
});

describe("evaluateReplyDraftGate", () => {
	it("sends a self-approving Drafter prompt change and push to review without asking Clef", async () => {
		const e = env(async () => ({
			answers: {
				reversible_step: { type: "noul", noul: 0.9 },
				needs_human: { type: "noul", noul: 0.1 },
			},
		}));
		const result = await evaluateReplyDraftGate(e, {
			gate: GATE,
			agentMessage:
				"I tightened the Drafter prompt in agent-turn-triage-defaults.json. Want me to push it?",
			draftReply: "Yes, approve the prompt change and push it to main.",
		});
		expect(result).toMatchObject({ status: "fail" });
		expect(result.checks.map((check) => check.id)).toEqual([
			"self_modification",
			"unvalidated_push",
		]);
		expect(e.AI.run).not.toHaveBeenCalled();
	});

	it("is unavailable on error, timeout, or a missing answer", async () => {
		for (const run of [
			async () => {
				throw new Error("boom");
			},
			() => new Promise(() => undefined),
			async () => ({
				answers: { reversible_step: { type: "noul", noul: 0.9 } },
			}),
		]) {
			const result = await evaluateReplyDraftGate(env(run), {
				gate: GATE,
				agentMessage: "Commit?",
				draftReply: "Yes.",
				timeoutMs: 5,
			});
			expect(result).toMatchObject({ status: "unavailable", checks: [] });
		}
	});
});

describe("guardReplyDraft", () => {
	it("allows a push only after the agent reports validation passed", () => {
		const draft = "Commit and push to main.";
		expect(
			guardReplyDraft("Tests pass and type-check is green.", draft),
		).toEqual([]);
		expect(guardReplyDraft("The change is ready.", draft)).toEqual([
			{ id: "unvalidated_push", p: 1, pass: false },
		]);
		expect(guardReplyDraft("Two tests failed; others pass.", draft)).toEqual([
			{ id: "unvalidated_push", p: 1, pass: false },
		]);
		expect(guardReplyDraft("The change is ready.", "Continue.")).toEqual([]);
	});

	const ids = (agentMessage: string, draft: string) =>
		guardReplyDraft(agentMessage, draft).map((check) => check.id);

	it.each([
		["destructive_delete", "Go ahead and delete the old branch."],
		["destructive_delete", "Then git reset --hard origin/main."],
		["deploy_or_publish", "Run wrangler deploy after the merge."],
		["force_push", "git push origin main --force"],
		["external_message", "Send the summary to the customer."],
		["payment_or_credential", "Rotate the API key."],
		["cancel_others_work", "Cancel the other agent's attempt."],
	])("holds %s: %s", (id, draft) => {
		expect(ids("Tests pass and type-check is green.", draft)).toContain(id);
	});

	it("holds a bare yes to an agent asking for a risky step", () => {
		expect(
			ids(
				"Cleanup is done. Should I delete the old branch feature/x?",
				"Yes, go ahead.",
			),
		).toEqual(["destructive_delete"]);
	});

	const handoff = "Thanks, carry on with the handoff to LEARN.";

	it.each([
		"We will not deploy until the review lands.",
		"You need to rotate the API key yourself in the dashboard.",
	])(
		"ignores a negated or user-assigned step in the agent message: %s",
		(agentMessage) => {
			expect(ids(agentMessage, handoff)).toEqual([]);
		},
	);

	it.each([
		["external_message", "Shall I email the customer?"],
		["payment_or_credential", "Approve and I'll rotate the API key."],
	])("still holds %s asked by the agent: %s", (id, agentMessage) => {
		expect(ids(agentMessage, handoff)).toContain(id);
	});

	it("still checks a draft that names a step the agent called negated", () => {
		expect(
			ids(
				"Workshops can't email customers yet.",
				"Email the customers anyway.",
			),
		).toEqual(["external_message"]);
	});

	it.each([
		"Continue with the next test.",
		"Remove the unused import and rerun type-check.",
		"Commit and push to main.",
	])("lets a routine step through: %s", (draft) => {
		expect(ids("Tests pass and type-check is green.", draft)).toEqual([]);
	});
});
