import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ProvisionalOutcome } from "@tedix/api-contract/contracts/tedi-approvals";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	listProvisionalOutcomes: vi.fn(),
	promoteProvisionalOutcome: vi.fn(),
	rollbackProvisionalOutcome: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { tediApprovals: api } }));
import { ProvisionalOutcomes } from "./provisional-outcomes";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const promoted: ProvisionalOutcome = {
	id: "10000000-0000-4000-8000-000000000001",
	tediId: "20000000-0000-4000-8000-000000000001",
	orgId: "30000000-0000-4000-8000-000000000001",
	conversationId: null,
	runId: null,
	kind: "draft",
	state: "promoted",
	title: "Example welcome email",
	payload: {},
	createdAt: "2026-12-01T10:00:00Z",
	promotionApprovalRequestId: "40000000-0000-4000-8000-000000000001",
	promotedAt: "2026-12-01T11:00:00Z",
	promotedBy: "user-1",
	rolledBackAt: null,
	rolledBackBy: null,
	rollbackReason: null,
};

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
	if (root) await act(async () => root?.unmount());
	host?.remove();
});

it("rolls a promoted outcome back with a reason and refreshes the list", async () => {
	let current = promoted;
	api.list.mockResolvedValue({
		data: [],
		pagination: { limit: 100, offset: 0, total: 0, hasMore: false },
	});
	api.listProvisionalOutcomes.mockImplementation(async () => ({
		data: [current],
	}));
	api.rollbackProvisionalOutcome.mockImplementation(async ({ reason }) => {
		current = {
			...promoted,
			state: "rolled_back",
			rolledBackAt: "2026-12-02T09:00:00Z",
			rolledBackBy: "user-1",
			rollbackReason: reason,
		};
		return current;
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root?.render(
			<QueryClientProvider client={client}>
				<ProvisionalOutcomes canChange tediNames={{}} />
			</QueryClientProvider>,
		),
	);
	const button = (label: string) =>
		[...host!.querySelectorAll("button")].find(
			(element) => element.textContent?.trim() === label,
		);
	await vi.waitFor(() => expect(button("Roll back")).toBeDefined());

	await act(async () => button("Roll back")?.click());
	const reason = host.querySelector<HTMLTextAreaElement>(
		'textarea[aria-label="Why roll this back"]',
	);
	expect(button("Confirm roll back")?.disabled).toBe(true);
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)?.set?.call(reason, "Sent to the wrong list");
		reason?.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => button("Confirm roll back")?.click());

	expect(api.rollbackProvisionalOutcome).toHaveBeenCalledWith({
		id: promoted.id,
		reason: "Sent to the wrong list",
	});
	await vi.waitFor(() =>
		expect(host?.textContent).toContain("Reason: Sent to the wrong list"),
	);
	expect(api.listProvisionalOutcomes).toHaveBeenCalledTimes(2);
	expect(button("Roll back")).toBeUndefined();
});
