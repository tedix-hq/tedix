import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { ProviderAuditPanel } from "./provider-audit-panel";

const { audit } = vi.hoisted(() => ({ audit: vi.fn() }));
vi.mock("@/lib/query-options/connections", () => ({
	providerAuditMutationOptions: () => ({ mutationFn: audit }),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(async () => {
	audit.mockReset();
	container = document.createElement("div");
	root = createRoot(container);
	client = new QueryClient();
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<ProviderAuditPanel />
			</QueryClientProvider>,
		),
	);
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
});

function button(label: string) {
	return [...container.querySelectorAll("button")].find(
		(element) => element.textContent?.trim() === label,
	)!;
}

it("shows a readable provider audit failure and retries the read", async () => {
	audit
		.mockRejectedValueOnce(new Error("Malformed Orpc Error Response"))
		.mockResolvedValueOnce({
			apps: [],
			issues: [],
			summary: { total: 3, critical: 0, warning: 0, info: 0 },
		});
	await act(async () => button("Run audit").click());
	await vi.waitFor(() => {
		const alert = container.querySelector('[role="alert"]');
		expect(alert?.textContent).toContain(
			"Provider settings could not be checked",
		);
		expect(alert?.textContent).not.toContain("Malformed Orpc Error Response");
	});
	await act(async () => button("Retry").click());
	await vi.waitFor(() =>
		expect(container.textContent).toContain("Checked 3 providers."),
	);
	expect(audit).toHaveBeenCalledTimes(2);
});

it("uses the singular for a clean audit of one provider", async () => {
	audit.mockResolvedValueOnce({
		apps: [{ appId: "provider-mail", name: "Mail" }],
		issues: [],
		summary: { total: 1, critical: 0, warning: 0, info: 0 },
	});
	await act(async () => button("Run audit").click());
	await vi.waitFor(() =>
		expect(container.textContent).toContain("Checked 1 provider."),
	);
	expect(container.textContent).not.toContain("1 providers");
});

it("uses the plural for two warnings in the summary", async () => {
	audit.mockResolvedValueOnce({
		apps: [
			{ appId: "provider-mail", name: "Mail" },
			{ appId: "provider-calendar", name: "Calendar" },
		],
		issues: [
			{
				appId: "provider-mail",
				code: "scope",
				severity: "warning",
				message: "Missing scope",
			},
			{
				appId: "provider-calendar",
				code: "scope",
				severity: "warning",
				message: "Missing scope",
			},
		],
		summary: { total: 2, critical: 0, warning: 2, info: 0 },
	});
	await act(async () => button("Run audit").click());
	await vi.waitFor(() =>
		expect(container.textContent).toContain("0 critical · 2 warnings · 0 info"),
	);
});

it("shows severity totals and badges with provider names in severity order", async () => {
	audit.mockResolvedValueOnce({
		apps: [
			{ appId: "provider-mail", name: "Mail" },
			{ appId: "provider-calendar", name: "Calendar" },
		],
		issues: [
			{
				appId: "unknown-app",
				code: "logo",
				severity: "info",
				message: "Missing logo",
			},
			{
				appId: "provider-calendar",
				code: "scope",
				severity: "warning",
				message: "Missing scope",
			},
			{
				appId: "provider-mail",
				code: "redirect",
				severity: "critical",
				message: "Invalid redirect",
			},
		],
		summary: { total: 3, critical: 1, warning: 1, info: 1 },
	});
	await act(async () => button("Run audit").click());
	await vi.waitFor(() => {
		const list = container.querySelector('[aria-label="Audit findings"]');
		expect(list?.previousElementSibling?.textContent).toBe(
			"1 critical · 1 warning · 1 info",
		);
		const rows = [...list!.querySelectorAll("li")];
		expect(rows.map((row) => row.textContent)).toEqual([
			"MailCriticalInvalid redirect",
			"CalendarWarningMissing scope",
			"unknown-appInfoMissing logo",
		]);
		expect(
			rows.map((row) => row.querySelector('[data-slot="badge"]')?.textContent),
		).toEqual(["Critical", "Warning", "Info"]);
	});
});
