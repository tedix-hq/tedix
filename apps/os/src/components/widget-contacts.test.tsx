import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type {
	EmbeddedContactCompany,
	EmbeddedContactUser,
} from "@tedix/api-contract/schemas/embedded-contact";
import { DEFAULT_EMBEDDED_WIDGET_ACCESS } from "@tedix/api-contract/schemas/embedded-widget-access";
const calls = vi.hoisted(() => ({
	list: vi.fn(),
	detail: vi.fn(),
	history: vi.fn(),
	access: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tedis: {
			listWidgetContacts: calls.list,
			getWidgetContact: calls.detail,
			listWidgetAccessConfigurations: calls.access,
		},
		analytics: { getEmbeddedProviderActivity: calls.history },
	},
}));
import { WidgetContacts } from "./widget-contacts";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const company: EmbeddedContactCompany = {
	installationId: "11111111-1111-4111-8111-111111111111",
	externalTenantId: "8042",
	name: "Initech",
	customAttributes: {
		city: "Monterrey",
		plan_name: "Business",
		plan_id: "42",
		active: true,
	},
	firstSeenAt: "2025-01-01T00:00:00Z",
	lastSeenAt: "2025-02-01T00:00:00Z",
};
const person: EmbeddedContactUser = {
	installationId: company.installationId,
	externalTenantId: company.externalTenantId,
	hostUserId: "6190",
	name: "Jordan Rivera",
	email: "jordan@example.com",
	role: "garage_owner",
	customAttributes: { language: "es", visits: 4, trial_user: false },
	firstSeenAt: "2025-01-01T00:00:00Z",
	lastSeenAt: "2025-02-01T00:00:00Z",
};
const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});
beforeEach(() => {
	vi.clearAllMocks();
	calls.access.mockResolvedValue({ data: [] });
	calls.history.mockRejectedValue(new Error("History unavailable"));
	calls.detail.mockResolvedValue({ company, user: person });
});
async function render(element: React.ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
		client.clear();
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>{element}</QueryClientProvider>,
		);
	});
	return container;
}
async function click(text: string) {
	const button = Array.from(document.querySelectorAll("button")).find(
		(element) => element.textContent === text,
	);
	expect(button, text).toBeDefined();
	await act(async () => button!.click());
}
it("keeps identical host user IDs in different companies as distinct profiles", async () => {
	const otherCompany = {
		...company,
		installationId: "22222222-2222-4222-8222-222222222222",
		externalTenantId: "999",
		name: "Globex",
	};
	const otherPerson = {
		...person,
		installationId: otherCompany.installationId,
		externalTenantId: otherCompany.externalTenantId,
		name: "Another Jordan",
	};
	calls.list.mockResolvedValue({
		people: [person, otherPerson],
		companies: [company, otherCompany],
		total: 2,
		nextOffset: null,
	});
	calls.detail.mockImplementation(
		async ({ installationId }: { installationId: string }) =>
			installationId === otherCompany.installationId
				? { company: otherCompany, user: otherPerson }
				: { company, user: person },
	);
	await render(<WidgetContacts onAudience={vi.fn()} />);
	await vi.waitFor(() =>
		expect(document.body.textContent).toContain("Another Jordan"),
	);
	await click("Another Jordan");
	await vi.waitFor(() =>
		expect(
			document.querySelector('[aria-label="Profile details"]')?.textContent,
		).toContain("Company ID: 999"),
	);
	expect(calls.detail).toHaveBeenCalledWith(
		{ installationId: otherCompany.installationId, hostUserId: "6190" },
		expect.anything(),
	);
});

it("keeps customers visible and recovers access settings when Retry is clicked", async () => {
	calls.list.mockResolvedValue({
		people: [person],
		companies: [company],
		total: 1,
		nextOffset: null,
	});
	calls.access.mockRejectedValueOnce(new Error("Access settings unavailable"));
	calls.access.mockResolvedValue({
		data: [
			{
				installationId: company.installationId,
				externalTenantId: company.externalTenantId,
				allowedOrigin: "https://example.com",
				status: "active",
				revision: 0,
				policy: DEFAULT_EMBEDDED_WIDGET_ACCESS,
				updatedAt: null,
				updatedBy: null,
			},
		],
	});

	const container = await render(<WidgetContacts onAudience={vi.fn()} />);
	await vi.waitFor(() => {
		expect(container.textContent).toContain(
			"Widget access settings could not be loaded",
		);
		expect(container.querySelector("table")?.textContent).toContain(
			person.name,
		);
	});
	await click("Companies");
	await vi.waitFor(() =>
		expect(container.querySelector("table")?.textContent).toContain(
			company.name,
		),
	);
	await click("Retry");
	await vi.waitFor(() => {
		expect(container.querySelector('[data-slot="load-error"]')).toBeNull();
		expect(container.querySelector("tbody td:nth-child(2)")?.textContent).toBe(
			"On",
		);
	});
});
