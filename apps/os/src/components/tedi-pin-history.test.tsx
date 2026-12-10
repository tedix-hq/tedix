import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const controlPlaneApi = vi.hoisted(() => ({
	listTediControlPlaneBindingHistory: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { controlPlane: controlPlaneApi } }));

import { TediPinHistory } from "./tedi-pin-history";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(data: unknown[]) {
	controlPlaneApi.listTediControlPlaneBindingHistory.mockResolvedValue({
		data,
	});
	const host = document.createElement("div");
	document.body.append(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		createRoot(host).render(
			<QueryClientProvider client={client}>
				<TediPinHistory tediId="t1" />
			</QueryClientProvider>,
		);
	});
	await vi.waitFor(() =>
		expect(host.querySelector('[role="status"]')).toBeNull(),
	);
	return host;
}

describe("TediPinHistory", () => {
	it("lists pin changes with their reason", async () => {
		const host = await render([
			{
				id: "h1",
				organizationId: "o",
				tediId: "t1",
				kind: "policy_pack",
				previousRevisionId: "r1",
				revisionId: "r2",
				changedBy: null,
				changeReason: "Tighten spend limits",
				effectiveAt: "2026-08-12T08:30:00.000Z",
			},
		]);
		expect(
			host.querySelector("[data-pin-kind=policy_pack]")?.textContent,
		).toContain("Policy pack moved to a new revision — Tighten spend limits");
	});

	it("shows an empty state when nothing was pinned", async () => {
		const host = await render([]);
		expect(host.textContent).toContain("No pins recorded");
	});
});
