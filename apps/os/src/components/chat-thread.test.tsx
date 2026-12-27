import { renderToStaticMarkup } from "react-dom/server";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { describe, expect, it } from "vite-plus/test";
import { approvalsFromRunSet } from "./chat-approvals-from-run-set";
import { contextUsedItems } from "./chat-context-used";
import { SendFailureBanner } from "./chat-message-parts";
import {
	type ChatContext,
	decodeChatContext,
	encodeChatContext,
	nextIdempotencyKey,
	restoreChatDraft,
} from "./chat-transcript";
import {
	isBlockingApprovalCard,
	nextSessionAutoApproval,
} from "./use-chat-approvals";

const ORG_ID = "33333333-3333-4333-8333-333333333333";
const RUN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("chat transcript draft and context", () => {
	it("reads and writes the persisted context envelope", () => {
		const context: ChatContext = {
			kind: "workspace",
			id: "design",
			label: "Design: café",
		};
		const content = "Review this draft.";
		const stored =
			"[[tedix-context:workspace:design:Design%3A%20caf%C3%A9]]\n\nReview this draft.";

		expect(decodeChatContext(stored)).toEqual({ context, content });
		expect(encodeChatContext(context, content)).toBe(stored);
	});

	it("restores saved drafts for both new and existing conversations", () => {
		const drafts = new Map([
			["tedix-os:chat-draft:new", "New draft"],
			["tedix-os:chat-draft:home:os:example", "Existing draft"],
		]);
		const storage = { getItem: (key: string) => drafts.get(key) ?? null };

		expect(restoreChatDraft(storage, null)).toBe("New draft");
		expect(restoreChatDraft(storage, "home:os:example")).toBe("Existing draft");
	});
});

describe("SendFailureBanner", () => {
	it.each([
		{ outcomeUnknown: true, draftHeld: false, showsRetry: false },
		{ outcomeUnknown: true, draftHeld: true, showsRetry: true },
		{ outcomeUnknown: false, draftHeld: false, showsRetry: true },
	])(
		"shows Retry=$showsRetry when outcomeUnknown=$outcomeUnknown, draftHeld=$draftHeld",
		({ outcomeUnknown, draftHeld, showsRetry }) => {
			const banner = document.createElement("div");
			banner.innerHTML = renderToStaticMarkup(
				<SendFailureBanner
					outcomeUnknown={outcomeUnknown}
					draftHeld={draftHeld}
					onRetry={() => {}}
				/>,
			);
			const buttons = Array.from(banner.querySelectorAll("button"));
			expect(
				buttons.some((button) => button.textContent?.trim() === "Try again"),
			).toBe(showsRetry);
		},
	);
});

describe("contextUsedItems", () => {
	it("allows only attributable run context and excludes secret-shaped metadata", () => {
		const runs: HomeRun[] = [
			{
				id: RUN_ID,
				organizationId: ORG_ID,
				conversationId: "home:workspace",
				status: "completed",
				createdAt: "2026-08-21T12:00:00.000Z",
				metadata: {
					modelRef: "azure-openai/gpt-5.6-luna",
					accessToken: "must-never-render",
					apiKey: "must-never-render",
				},
			},
		];
		const items = contextUsedItems(runs);
		expect(items.map((item) => item.value)).toEqual(
			expect.arrayContaining([ORG_ID, "azure-openai/gpt-5.6-luna"]),
		);
		expect(JSON.stringify(items)).not.toContain("must-never-render");
	});

	it("shows only numbers and known strings for history compaction", () => {
		const run = (historyCompaction: unknown): HomeRun =>
			({
				id: RUN_ID,
				organizationId: ORG_ID,
				conversationId: "home:workspace",
				status: "completed",
				createdAt: "2026-08-21T12:00:00.000Z",
				metadata: { contextManifest: { historyCompaction } },
			}) as HomeRun;
		const value = (historyCompaction: unknown) =>
			contextUsedItems([run(historyCompaction)]).find(
				(item) => item.label === "History compaction",
			)?.value;
		expect(
			value({ compactedMessages: {}, retainedMessages: [], source: {} }),
		).toBe("0 messages compacted; 0 retained (unknown)");
		expect(
			value({ compactedMessages: 6, retainedMessages: 4, source: "summary" }),
		).toBe("6 messages compacted; 4 retained (summary)");
	});
});

describe("nextSessionAutoApproval", () => {
	const approval = (id: string, scope: string) => ({
		approvalId: id,
		runId: `${id}-run`,
		summary: "Approve delegation",
		status: "pending" as const,
		sessionScopeKey: scope,
	});

	it("matches only the allowed delegation target and skips attempted cards", () => {
		const cards = [
			approval("cmo-1", "delegate:cmo"),
			approval("cto-1", "delegate:cto"),
			approval("cmo-2", "delegate:cmo"),
		];
		expect(
			nextSessionAutoApproval(
				cards,
				new Set(["delegate:cmo"]),
				new Set(["cmo-1"]),
			)?.approvalId,
		).toBe("cmo-2");
		expect(
			nextSessionAutoApproval(cards, new Set(["delegate:ceo"]), new Set()),
		).toBeNull();
	});
});

describe("delegation approval cards", () => {
	function cards(
		status: "completed" | "failed" | "canceled" | "requires_approval",
		reason = "target not active",
	) {
		return approvalsFromRunSet({
			runs: [
				{
					id: RUN_ID,
					organizationId: ORG_ID,
					conversationId: "home:main",
					status,
					createdAt: "2026-10-05T10:00:00.000Z",
					metadata: {
						homeDelegation: {
							decision: { mode: "needs_approval", reason },
							workOrder: { targetTediId: "cto", status: "draft" },
						},
					},
				},
			],
			approvalMirrors: {},
		});
	}
	it.each(["completed", "failed", "canceled"] as const)(
		"keeps a %s proposal in history without blocking composition or auto-approving",
		(status) => {
			const history = cards(status);
			expect(history).toHaveLength(1);
			expect(history.filter(isBlockingApprovalCard)).toEqual([]);
			expect(
				nextSessionAutoApproval(history, new Set(["delegate:cto"]), new Set()),
			).toBeNull();
		},
	);
	it("keeps the internal workstation reason out of the approval detail and tooltip", () => {
		const reason =
			"embodied work for an isolate with a cold workstation lease; approve to dispatch";
		const [card] = cards("requires_approval", reason);
		expect(card?.detail).toContain("workstation");
		expect(card?.detail).not.toContain(reason);
		expect(card?.reasonCode).toBeNull();
	});
	it("rejects no-action and expired cards even if a session scope is present", () => {
		const pending = cards("requires_approval")[0]!;
		for (const card of [
			{ ...pending, decisionMode: "no_action" as const },
			{ ...pending, expired: true },
		]) {
			expect(
				nextSessionAutoApproval([card], new Set(["delegate:cto"]), new Set()),
			).toBeNull();
		}
	});
});

it("gives separate sends distinct idempotency keys", () => {
	expect(nextIdempotencyKey(null)).not.toBe(nextIdempotencyKey(null));
});
