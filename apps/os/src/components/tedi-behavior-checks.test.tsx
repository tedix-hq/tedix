import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const evalsApi = vi.hoisted(() => ({
	list: vi.fn(),
	listRuns: vi.fn(),
	getRun: vi.fn(),
}));
const userSettingsApi = vi.hoisted(() => ({
	getContext: vi.fn(async () => ({ organization: { id: "org_fictional" } })),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tenantBehavioralEvals: evalsApi,
		userSettings: userSettingsApi,
	},
}));

import { TediBehaviorChecks } from "./tedi-behavior-checks";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(definitions: unknown[], runs: unknown[] = []) {
	evalsApi.list.mockResolvedValue(definitions);
	evalsApi.listRuns.mockResolvedValue(runs);
	const host = document.createElement("div");
	document.body.append(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		createRoot(host).render(
			<QueryClientProvider client={client}>
				<TediBehaviorChecks tediId="t1" />
			</QueryClientProvider>,
		);
	});
	await vi.waitFor(() =>
		expect(host.querySelector('[role="status"]')).toBeNull(),
	);
	return host;
}

const definition = {
	id: "d1",
	organizationId: "org_fictional",
	tediId: "t1",
	name: "Routes refunds to billing",
	latestRevision: 3,
	createdAt: "2026-12-01T08:00:00.000Z",
};

describe("TediBehaviorChecks", () => {
	it("shows a check's failed run with its status and last error", async () => {
		const host = await render(
			[
				definition,
				{ ...definition, id: "d2", tediId: "other", name: "Other tedi" },
			],
			[
				{
					id: "r1",
					organizationId: "org_fictional",
					definitionId: "d1",
					revisionId: "rev3",
					tediId: "t1",
					status: "failed",
					version: 4,
					idempotencyKey: "k",
					payloadDigest: "p",
					manifest: null,
					manifestDigest: null,
					passed: null,
					lastAdvanceError: "Home run did not start",
					lastAdvanceErrorPhase: "dispatch",
					lastAdvanceErrorRetryable: false,
					createdAt: "2026-12-09T08:00:00.000Z",
					updatedAt: "2026-12-09T08:05:00.000Z",
				},
			],
		);
		expect(evalsApi.listRuns.mock.calls[0]?.[0]).toMatchObject({
			organizationId: "org_fictional",
			definitionId: "d1",
		});
		const check = host.querySelector("[data-behavior-check=d1]");
		expect(check?.textContent).toContain("Routes refunds to billing");
		expect(check?.textContent).toContain("Revision 3");
		const run = host.querySelector("[data-behavior-run=r1]");
		expect(run?.textContent).toContain("Failed");
		expect(run?.textContent).toContain("Home run did not start");
		expect(host.textContent).not.toContain("Other tedi");
	});

	it("shows an empty message when no checks are defined", async () => {
		const host = await render([]);
		expect(host.textContent).toContain("No behavior checks");
	});
});
