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
		{
			outcomeUnknown: true,
			draftHeld: false,
			hasHandler: true,
			showsRetry: false,
		},
		{
			outcomeUnknown: true,
			draftHeld: true,
			hasHandler: true,
			showsRetry: true,
		},
		{
			outcomeUnknown: false,
			draftHeld: false,
			hasHandler: true,
			showsRetry: true,
		},
		{
			outcomeUnknown: false,
			draftHeld: false,
			hasHandler: false,
			showsRetry: false,
		},
	])(
		"shows Retry=$showsRetry when outcomeUnknown=$outcomeUnknown, draftHeld=$draftHeld, hasHandler=$hasHandler",
		({ outcomeUnknown, draftHeld, hasHandler, showsRetry }) => {
			const banner = document.createElement("div");
			banner.innerHTML = renderToStaticMarkup(
				<SendFailureBanner
					outcomeUnknown={outcomeUnknown}
					draftHeld={draftHeld}
					onRetry={hasHandler ? () => {} : undefined}
				/>,
			);
			const buttons = Array.from(banner.querySelectorAll("button"));
			expect(
				buttons.some((button) => button.textContent?.trim() === "Retry"),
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
				usage: {
					pricing: null,

					inputTokens: 7105,
					outputTokens: 198,
					reasoningTokens: 83,
					totalTokens: 7303,
					costUsd: 0.01,
				},
				delegatedTediId: "tedi-cto",
				createdAt: "2026-08-21T12:00:00.000Z",
				metadata: {
					modelRef: "azure-openai/gpt-5.6-luna",
					routerVersion: "router-v1",
					kernelRoute: { routeKind: "delegate_tedi" },
					contextManifest: {
						version: 1,
						budgetTokens: 124000,
						inputTokens: 7105,
						sources: [
							{ name: "workspace", count: 1 },
							{ name: "history", count: 4 },
						],
						historyCompaction: null,
					},
					accessToken: "must-never-render",
					apiKey: "must-never-render",
				},
			},
		];
		const items = contextUsedItems(runs);
		expect(items).toEqual(
			expect.arrayContaining([
				{ label: "Organization", value: ORG_ID },
				{ label: "Model", value: "azure-openai/gpt-5.6-luna" },
				{ label: "Route", value: "delegate_tedi" },
				{ label: "Delegated tedi", value: "tedi-cto" },
				{
					label: "Context sources",
					value: "workspace: 1 → history: 4",
				},
				{ label: "Model input", value: "7105 tokens" },
				{ label: "Reasoning usage", value: "83 tokens" },
				{ label: "Context budget", value: "124000 tokens" },
				{ label: "History compaction", value: "Not applied" },
			]),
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
	it("uses tedi wording when the target name is unavailable", () => {
		const [card] = cards("requires_approval");
		expect(card?.detail).toBe(
			"Sends a request to the selected tedi on your behalf. This tedi is paused and needs a go-ahead to wake up for this.",
		);
	});
	it("shows the workstation approval action without exposing the stored reason in the tooltip", () => {
		const [card] = cards(
			"requires_approval",
			"embodied work for an isolate with a cold workstation lease; approve to dispatch",
		);
		expect(card?.detail).toContain("Approve to start");
		expect(card?.detail).toContain("workstation and begin the work.");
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

describe("nextIdempotencyKey", () => {
	it("mints a key for a fresh send and keeps it stable across a retry", () => {
		let minted = 0;
		const generate = () => {
			minted += 1;
			return `key-${minted}`;
		};
		const first = nextIdempotencyKey(null, generate);
		expect(first).toBe("key-1");
		// Simulated retry after a failure: the held key wins, nothing new mints.
		const retried = nextIdempotencyKey(first, generate);
		expect(retried).toBe("key-1");
		expect(minted).toBe(1);
		// Only after success clears the ref does a new send mint a new key.
		expect(nextIdempotencyKey(null, generate)).toBe("key-2");
	});
});
