import type { McpPaymentEvent } from "@tedix/api-contract/schemas/mcp-payments";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { PaymentEventsTable } from "@/components/admin-payments-events-table";

const NAMED_TEDI = "11111111-1111-4111-8111-111111111111";
const UNKNOWN_TEDI = "22222222-2222-4222-8222-222222222222";

vi.mock("@/lib/use-tedi-names", () => ({
	useTediNames: () => ({ [NAMED_TEDI]: "Finance Tedi" }),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

function paymentEvent(id: string, tediId: string): McpPaymentEvent {
	return {
		id,
		requirementId: `req-${id}`,
		eventType: "payment_settled",
		status: "settled",
		protocol: "x402",
		mode: "live",
		network: "base",
		asset: "USDC",
		currency: "USDC",
		amount: "0.5",
		recipient: "0xrecipient",
		resource: null,
		appId: null,
		appSlug: "search",
		organizationId: "org",
		toolRowId: null,
		toolId: "search_web",
		tediId,
		userId: null,
		clientId: null,
		authType: null,
		traceId: null,
		toolArgsHash: null,
		settled: true,
		requirements: null,
		paymentProof: null,
		paymentResponse: null,
		budgetPolicy: null,
		budgetDecision: null,
		decisionRationale: null,
		auditEventId: null,
		rationaleRecordId: null,
		createdAt: "2026-12-15T12:00:00Z",
	};
}

it("labels a tedi by name, falling back to its short ID, with the full ID as tooltip", () => {
	act(() =>
		root.render(
			<PaymentEventsTable
				events={[
					paymentEvent("named", NAMED_TEDI),
					paymentEvent("unknown", UNKNOWN_TEDI),
				]}
				onSelectReceipt={() => {}}
				onRequestIncrease={() => {}}
			/>,
		),
	);

	const named = [...host.querySelectorAll(`[title="${NAMED_TEDI}"]`)];
	expect(named.length).toBeGreaterThan(0);
	for (const label of named) expect(label.textContent).toBe("Finance Tedi");
	expect(host.textContent).not.toContain(NAMED_TEDI.slice(0, 8));

	const unknown = [...host.querySelectorAll(`[title="${UNKNOWN_TEDI}"]`)];
	expect(unknown.length).toBeGreaterThan(0);
	for (const label of unknown) expect(label.textContent).toBe("22222222...");
});
