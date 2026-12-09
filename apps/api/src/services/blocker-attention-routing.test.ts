import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { blockerAttentionRouting } from "./blocker-attention-routing";
const mocks = vi.hoisted(() => ({
	work: vi.fn(),
	blockers: vi.fn(),
	delegate: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/delegated-approvals", () => ({
	preferredVerificationDelegate: mocks.delegate,
}));
vi.mock("@tedix/db/queries/work-items/crud", () => ({
	getWorkItemById: mocks.work,
}));
vi.mock("@tedix/db/queries/work-items/relations", () => ({
	queryWorkItemBlockers: mocks.blockers,
}));
const context = { db: {} } as BaseContext;
const actor = { type: "tedi" as const, id: "worker" };
const input = {
	kind: "question",
	subject: "Inspect the lane?",
	prompt: "Check the last Attempt before retrying.",
	workItemId: "work",
};
beforeEach(() => {
	vi.resetAllMocks();
	mocks.work.mockResolvedValue({
		id: "work",
		stewardType: "tedi",
		stewardId: "steward",
	});
	mocks.blockers.mockResolvedValue([]);
});
it.each([
	"Clean up the tests?",
	"Retry failed checks?",
	"Inspect the lane?",
	"File the backlog?",
	"Triage Unfiled?",
	"Triage dropped-risk?",
	"Tool discovery?",
])(
	"returns routine repair to a recorded machine owner: %s",
	async (subject) => {
		expect(
			await blockerAttentionRouting(context, "org", actor, {
				...input,
				subject,
			}),
		).toMatchObject({
			target: { type: "tedi", id: "steward" },
			evidenceRef: "/work/items/work",
		});
		expect(mocks.work).toHaveBeenCalledWith(context.db, "work", "org");
	},
);
it("uses the actual nonterminal dependency owner, never a suggested unrelated owner", async () => {
	mocks.blockers.mockResolvedValue([
		{ id: "dependency", disposition: "accepted" },
	]);
	mocks.work.mockResolvedValueOnce({ id: "work" }).mockResolvedValueOnce({
		id: "dependency",
		accountableOwnerType: "tedi",
		accountableOwnerId: "repair-owner",
	});
	expect(
		await blockerAttentionRouting(context, "org", actor, {
			...input,
			metadata: { blockerWorkItemId: "dependency", suggestedOwnerId: "person" },
		}),
	).toMatchObject({
		target: { type: "tedi", id: "repair-owner" },
		evidenceRef: "/work/items/dependency",
	});
});
it.each([
	{ blockers: [] },
	{ blockers: [{ id: "dependency", disposition: "completed" }] },
])("rejects an invented or resolved dependency: %j", async ({ blockers }) => {
	mocks.blockers.mockResolvedValue(blockers);
	expect(
		await blockerAttentionRouting(context, "org", actor, {
			...input,
			metadata: { blockerWorkItemId: "dependency" },
		}),
	).toBeNull();
});
it("returns ownerless repair to the authenticated machine without granting authority", async () => {
	mocks.work.mockResolvedValue({
		id: "work",
		stewardType: "user",
		stewardId: "person",
	});
	expect(
		await blockerAttentionRouting(context, "org", actor, input),
	).toMatchObject({ target: actor });
});
it("does not route a foreign Work or a human-authored ask", async () => {
	mocks.work.mockResolvedValue(null);
	expect(
		await blockerAttentionRouting(context, "foreign", actor, input),
	).toBeNull();
	expect(
		await blockerAttentionRouting(
			context,
			"org",
			{ type: "user", id: "person" },
			input,
		),
	).toBeNull();
});
it.each([
	"Provide credentials",
	"Complete sign-in and consent",
	"Pay the invoice",
	"Send the customer an email",
	"Choose the business strategy",
	"Grant access to the private workspace",
	"Delete the production database",
	"Export personal data",
	"Complete the human presence check",
])(
	"keeps a reserved blocker human even when the subject is routine: %s",
	async (prompt) => {
		expect(
			await blockerAttentionRouting(context, "org", actor, {
				...input,
				prompt,
			}),
		).toBeNull();
		expect(mocks.work).not.toHaveBeenCalled();
	},
);
it.each([
	{ protectedEffects: ["consent"] },
	{ protectedEffects: "malformed" },
	{ approvalOperation: "pay" },
	{ decisionDeck: {} },
	{ riskLevel: "critical" },
	{ internalAction: { classId: "approval.consent", agentOwned: true } },
])(
	"a model declaration cannot waive reserved approval: %j",
	async (metadata) => {
		expect(
			await blockerAttentionRouting(context, "org", actor, {
				...input,
				metadata,
			}),
		).toBeNull();
	},
);

it("routes an ordinary engineering question to the configured lead before the steward", async () => {
	mocks.work.mockResolvedValue({
		id: "work",
		workKind: "coding",
		accountableOwnerType: "user",
		accountableOwnerId: "owner",
		stewardType: "tedi",
		stewardId: "steward",
	});
	mocks.delegate.mockResolvedValue({ type: "external_agent", id: "lead" });
	expect(
		await blockerAttentionRouting(context, "org", actor, {
			...input,
			subject: "Can we re-kind this Work?",
			prompt: "No source edit is required.",
		}),
	).toMatchObject({ target: { type: "external_agent", id: "lead" } });
	expect(mocks.delegate).toHaveBeenCalledWith(context.db, "org", "owner");
});

it("sends a non-owner-only agent question to the lead and keeps owner-only asks", async () => {
	mocks.work.mockResolvedValue({
		id: "work",
		accountableOwnerType: "user",
		accountableOwnerId: "owner",
	});
	mocks.delegate.mockResolvedValue({ type: "external_agent", id: "lead" });
	const ask = (subject: string, from = actor) =>
		blockerAttentionRouting(context, "org", from, {
			...input,
			subject,
			prompt: "",
			requestedFrom: { type: "user", id: "owner" },
		});
	expect(
		await ask("Which deployment strategy should we use for config?"),
	).toMatchObject({ target: { type: "external_agent", id: "lead" } });
	expect(await ask("Has the signed application been submitted?")).toMatchObject(
		{ target: { type: "external_agent", id: "lead" } },
	);
	// The lead asking the owner is an escalation, not a loop back to itself.
	expect(
		await ask("Which deployment strategy should we use for config?", {
			type: "external_agent",
			id: "lead",
		} as never),
	).toBeNull();
	for (const subject of [
		"Allow a read-only Google Drive check?",
		"What hourly pay did you and Adriana agree to?",
		"Write the Show HN submission and first comment",
		"Who should be invited to Azul, and what role should they have?",
	])
		expect(await ask(subject)).toBeNull();
});
