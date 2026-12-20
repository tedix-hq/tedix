import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	getReviewManifest: vi.fn(),
	resolveReviewManifest: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { tediApprovals: api } }));
import { ApprovalManifestReview } from "./approval-manifest-review";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const id = "00000000-0000-4000-8000-000000000001";
const hash = `sha256:${"a".repeat(64)}`;
const approval: ApprovalRequest = {
	id,
	tediId: id,
	orgId: id,
	actionType: "home_tool_write",
	description:
		"Create the exact approved draft, preserving the complete description.",
	payload: { args: { title: "Exact draft" } },
	status: "pending",
	createdAt: "2026-09-22T10:00:00Z",
	expiresAt: "2099-09-22T10:00:00Z",
	resolvedAt: null,
	resolvedBy: null,
	resolution: null,
	workflowId: null,
	review: {
		intent: "tool_write",
		state: "requires_decision",
		decisionMode: "approve_or_reject",
		outcome: null,
		safetyDefault: "deny_on_timeout",
		summary: "Create draft",
		operatorQuestion: "Create this draft?",
		timeout: {
			expired: false,
			terminalStatus: null,
			defaultDecision: null,
			reason: "Pending",
		},
		evidenceRefs: [],
		interaction: null,
	},
};
const manifest = {
	manifestHash: hash,
	generatedAt: "2026-09-22T10:00:00Z",
	actions: [
		{
			order: 1,
			inclusion: "requested" as const,
			canonicalInputHash: hash,
			approval,
			execution: { state: "none" as const, receiptId: null },
		},
	],
};
let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
let client: QueryClient;

afterEach(async () => {
	if (root) await act(async () => root?.unmount());
	root = undefined;
	host?.remove();
	client?.clear();
	vi.clearAllMocks();
});

async function mount() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	await act(async () => {
		root?.render(
			<QueryClientProvider client={client}>
				<ApprovalManifestReview approvalRequestIds={[id]} onClose={vi.fn()} />
			</QueryClientProvider>,
		);
	});
	await vi.waitFor(() =>
		expect(host.textContent).toContain(approval.description),
	);
}
function button(label: string) {
	const found = [...host.querySelectorAll("button")].find(
		(node) => node.textContent === label,
	);
	if (!found) throw new Error(`Missing ${label}`);
	return found;
}

describe("Ordered exact approval review", () => {
	it.each([
		["pending", "none", "Waiting for review", "Not run yet"],
		["approved", "succeeded", "Approved", "Ran"],
		["approved", "failed", "Approved", "Failed"],
		["approved", "unknown", "Approved", "Result unknown"],
		["rejected", "none", "Rejected", "Not run yet"],
		["cancelled", "none", "Cancelled", "Not run yet"],
		["expired", "none", "Expired", "Not run yet"],
	])(
		"shows readable badges for %s and execution state %s",
		async (status, state, statusLabel, executionLabel) => {
			api.getReviewManifest.mockResolvedValue({
				...manifest,
				actions: [
					{
						...manifest.actions[0],
						approval: { ...approval, status },
						execution: { state, receiptId: null },
					},
				],
			});
			await mount();
			const badges = host.querySelectorAll(
				"ol[aria-label='Ordered approval requests'] [data-slot='badge']",
			);
			expect(Array.from(badges, (badge) => badge.textContent)).toEqual([
				"Selected",
				statusLabel,
				executionLabel,
			]);
		},
	);

	it("submits only explicit hash-bound choices and shows per-request results", async () => {
		api.getReviewManifest.mockResolvedValue(manifest);
		api.resolveReviewManifest.mockResolvedValue({
			manifest,
			results: [
				{
					approvalRequestId: id,
					outcome: "approved",
					reason: "Exact action executed",
				},
			],
		});
		await mount();
		expect(button("Submit explicit decisions").disabled).toBe(true);
		await act(async () => button("Choose approval").click());
		await act(async () => button("Submit explicit decisions").click());
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Observed outcomes"),
		);
		expect(
			host.querySelector(
				"[aria-label='Per-request outcomes'] [data-slot='badge']",
			)?.textContent,
		).toBe("Approved");
		expect(api.resolveReviewManifest).toHaveBeenCalledTimes(1);
		expect(api.resolveReviewManifest.mock.calls[0]?.[0]).toEqual({
			approvalRequestIds: [id],
			expectedManifestHash: hash,
			decisions: [
				{
					approvalRequestId: id,
					expectedCanonicalInputHash: hash,
					decision: "approve",
				},
			],
		});
		expect(button("Submit explicit decisions").disabled).toBe(true);
	});
	it("never retries uncertain writes and requires fresh review before new choices", async () => {
		api.getReviewManifest.mockResolvedValue(manifest);
		api.resolveReviewManifest.mockRejectedValue(
			new Error("Response unavailable"),
		);
		await mount();
		await act(async () => button("Choose veto").click());
		await act(async () => button("Submit explicit decisions").click());
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Response unavailable"),
		);
		expect(api.resolveReviewManifest).toHaveBeenCalledTimes(1);
		expect(button("Submit explicit decisions").disabled).toBe(true);
		expect(button("Choose approval").disabled).toBe(true);
		await act(async () => button("Refresh review").click());
		await vi.waitFor(() =>
			expect(button("Choose approval").disabled).toBe(false),
		);
		expect(button("Submit explicit decisions").disabled).toBe(true);
		expect(api.resolveReviewManifest).toHaveBeenCalledTimes(1);
	});
	it("clears choices when a refreshed manifest hash changes", async () => {
		api.getReviewManifest.mockResolvedValue(manifest);
		await mount();
		await act(async () => button("Choose approval").click());
		expect(button("Choose approval").getAttribute("aria-pressed")).toBe("true");
		const nextHash = `sha256:${"b".repeat(64)}`;
		api.getReviewManifest.mockResolvedValue({
			...manifest,
			manifestHash: nextHash,
			actions: [
				{
					...manifest.actions[0]!,
					canonicalInputHash: nextHash,
					approval: { ...approval, description: "Changed exact request" },
				},
			],
		});
		await act(async () => {
			await client.invalidateQueries();
		});
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Changed exact request"),
		);
		expect(button("Choose approval").getAttribute("aria-pressed")).toBe(
			"false",
		);
		expect(button("Submit explicit decisions").disabled).toBe(true);
	});
});
