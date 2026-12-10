import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const membersApi = vi.hoisted(() => ({ getMembershipReconciliation: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { members: membersApi } }));

import { MembershipReconciliationSummary } from "./membership-reconciliation-summary";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(report: unknown) {
	membersApi.getMembershipReconciliation.mockResolvedValue(report);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<MembershipReconciliationSummary organizationId="org-1" />
			</QueryClientProvider>,
		);
	});
	await vi.waitFor(() =>
		expect(container.textContent).not.toContain("Checking membership"),
	);
	return { container, unmount: () => act(() => root.unmount()) };
}

afterEach(() => vi.resetAllMocks());

describe("MembershipReconciliationSummary", () => {
	it("shows matched, missing and extra counts, and a plain empty state", async () => {
		const base = { tenantId: "t", checkedAt: "2026-12-10T00:00:00.000Z" };
		const row = {
			memberId: null,
			descopeUserId: null,
			email: null,
			role: null,
			descopeRoles: [],
		};
		const diverged = await render({
			...base,
			matchedCount: 7,
			divergences: [
				{ ...row, kind: "missing_descope" },
				{ ...row, kind: "missing_d1" },
				{ ...row, kind: "missing_d1" },
			],
		});
		const text = diverged.container.textContent ?? "";
		expect(text).toMatch(/Matched\s*7/);
		expect(text).toMatch(/Missing in Descope\s*1/);
		expect(text).toMatch(/Extra in Descope\s*2/);
		expect(diverged.container.querySelector("button")).toBeNull();
		await diverged.unmount();

		const empty = await render({ ...base, matchedCount: 4, divergences: [] });
		expect(empty.container.textContent).toContain(
			"No differences found: 4 matched.",
		);
		await empty.unmount();
	});
});
