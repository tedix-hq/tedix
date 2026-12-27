import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { CalendarPreview } from "./calendar-preview";
import type { BoundCalendarResource } from "./calendar-coordinator-readiness";
import { WorkspaceCalendarCoordinator } from "./workspace-calendar-coordinator";

const mocks = vi.hoisted(() => ({
	list: vi.fn(async () => [] as unknown[]),
	status: vi.fn(),
	activate: vi.fn(),
	accounts: vi.fn(async (_input: { scope: string }) => [] as unknown[]),
	resources: vi.fn(async () => ({ items: [] as unknown[] })),
	workers: vi.fn(async () => ({ data: [] as unknown[] })),
	skill: vi.fn(async () => ({ entry: null as unknown })),
	grants: vi.fn(async () => [] as unknown[]),
	revoke: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		calendarCoordinator: {
			list: () => mocks.list(),
			status: (input: unknown) => mocks.status(input),
			activate: (input: unknown) => mocks.activate(input),
			supportedAccounts: (input: { scope: string }) => mocks.accounts(input),
			listCalendars: async () => ({ calendars: [] }),
		},
		osWorkspaces: { resources: { list: () => mocks.resources() } },
		tedis: { list: () => mocks.workers() },
		skills: {
			listByOrg: async () => ({ entries: [] }),
			get: () => mocks.skill(),
		},
		personalResourceDelegations: {
			list: () => mocks.grants(),
			revoke: (input: unknown) => mocks.revoke(input),
		},
	},
}));

beforeEach(() => {
	vi.resetAllMocks();
});

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const RESOURCE = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "33333333-3333-4333-8333-333333333333";
const resource = {
	id: RESOURCE,
	workspaceId: WORKSPACE,
	connectionInstanceId: ACCOUNT,
	personalOwnerUserId: "owner",
	providerResourceId: "calendar",
	name: "Agency meetings",
	connectionScope: "user",
	resourceType: "calendar",
	status: "active",
} as BoundCalendarResource;

it("previews a Busy blocker without exposing source event identifiers", () => {
	const plan = {
		id: "plan",
		configurationId: "config",
		configurationRevision: 1,
		purpose: "reconcile",
		complete: true,
		createdAt: "2026-10-06",
		window: { start: "2026-10-06T00:00:00Z", end: "2026-10-07T00:00:00Z" },
		conflicts: [],
		snapshotFingerprints: {},
		actions: [
			{
				id: "action",
				kind: "create",
				destinationKey: RESOURCE,
				sourceKey: "private-source-event",
				sourceRouteKey: "source",
				sourceEventId: "secret-meeting-id",
				sourceRevision: null,
				destinationEventId: "new",
				expectedDestinationRevision: null,
				ownership: "platform",
				before: null,
				after: { start: "2026-10-06T10:00:00Z", end: "2026-10-06T11:00:00Z" },
			},
		],
	} as Parameters<typeof CalendarPreview>[0]["plan"];
	const html = renderToStaticMarkup(
		<CalendarPreview plan={plan} resources={[resource]} />,
	);
	expect(html).toContain("Add Busy blocker · Agency meetings");
	expect(html).not.toContain("secret-meeting-id");
	expect(html).not.toContain("private-source-event");
});

const configuration = {
	id: "44444444-4444-4444-8444-444444444444",
	revision: 7,
	mode: "active",
	actions: ["create"],
	tediId: "worker",
	skillId: "skill",
	skillRevision: 2,
	rollingDays: 30,
	calendars: [],
};

const activeStatus = {
	configuration,
	monitoring: "active",
	lastReceipt: null,
};

async function renderCoordinator() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	onTestFinished(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceCalendarCoordinator workspaceId={WORKSPACE} />
			</QueryClientProvider>,
		),
	);
	return host;
}

function button(scope: ParentNode, label: string) {
	return [...scope.querySelectorAll("button")].find(
		(candidate) => candidate.textContent === label,
	);
}

async function clickButton(scope: ParentNode, label: string) {
	await vi.waitFor(() => expect(button(scope, label)?.disabled).toBe(false));
	await act(async () => button(scope, label)!.click());
}

it("keeps Save disabled until the failed worker list is retried", async () => {
	const calendars = [
		{ ...resource, providerId: "google", connectionScope: "tenant" },
		{
			...resource,
			id: "55555555-5555-4555-8555-555555555555",
			providerId: "google",
			providerResourceId: "second-calendar",
			name: "Second calendar",
			connectionScope: "tenant",
		},
	];
	const saved = {
		...configuration,
		calendars: calendars.map((calendar) => ({
			workspaceResourceId: calendar.id,
			deliveryMode: "push",
		})),
	};
	mocks.list.mockResolvedValue([saved]);
	mocks.status.mockResolvedValue({ ...activeStatus, configuration: saved });
	mocks.resources.mockResolvedValueOnce({ items: calendars });
	mocks.accounts.mockImplementation(async ({ scope }) =>
		scope === "tenant"
			? [
					{
						adapter: "google",
						providerId: "google",
						connectionScope: "tenant",
						connectionInstanceId: ACCOUNT,
					},
				]
			: [],
	);
	mocks.workers
		.mockRejectedValueOnce(new Error("Failed to fetch"))
		.mockResolvedValueOnce({
			data: [{ id: saved.tediId, name: "Calendar worker", status: "active" }],
		});
	mocks.skill.mockResolvedValueOnce({
		entry: {
			tediId: saved.tediId,
			revision: saved.skillRevision,
			lifecycleState: "active",
			content:
				"---\ncapabilities:\n  mcp:\n    calendar: [reconcile_calendar_subscription]\n---\n",
			files: { "scripts/workflow.ts": "export {}" },
		},
	});
	const host = await renderCoordinator();
	await vi.waitFor(() =>
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"Calendar workers could not be loaded",
		),
	);
	expect(button(host, "Save setup")?.disabled).toBe(true);
	await clickButton(host, "Try again");
	await vi.waitFor(() =>
		expect(button(host, "Save setup")?.disabled).toBe(false),
	);
});

it("turns on monitoring using the saved review and shows the refreshed status", async () => {
	mocks.list.mockResolvedValue([configuration]);
	mocks.status.mockResolvedValue({
		...activeStatus,
		monitoring: "needs_attention",
	});
	mocks.activate.mockImplementation(async () => {
		const updated = { ...configuration, revision: 8 };
		mocks.status.mockResolvedValue({ ...activeStatus, configuration: updated });
		return updated;
	});

	const host = await renderCoordinator();
	await clickButton(host, "Turn on monitoring");
	expect(mocks.activate).toHaveBeenCalledExactlyOnceWith({
		id: configuration.id,
		expectedRevision: configuration.revision,
		actions: ["create"],
	});
	await vi.waitFor(() =>
		expect(host.querySelector('[role="status"]')?.textContent).toContain(
			"incoming changes are monitored",
		),
	);
});

it("shows an error when turning on monitoring fails", async () => {
	mocks.list.mockResolvedValue([configuration]);
	mocks.status.mockResolvedValue({
		...activeStatus,
		monitoring: "not_installed",
	});
	mocks.activate.mockRejectedValue(new Error("Failed to fetch"));

	const host = await renderCoordinator();
	await clickButton(host, "Turn on monitoring");
	await vi.waitFor(() =>
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"This calendar action could not be completed. Try again.",
		),
	);
});

it("retries a failed status read and shows the last result in plain words", async () => {
	mocks.list.mockResolvedValue([configuration]);
	mocks.status
		.mockRejectedValueOnce(new Error("Status unavailable"))
		.mockResolvedValue({
			...activeStatus,
			lastReceipt: { outcome: "conflict", mutations: [] },
		});

	const host = await renderCoordinator();
	await vi.waitFor(() =>
		expect(host.textContent).toContain(
			"Monitoring status could not be checked",
		),
	);
	await clickButton(host, "Try again");
	await vi.waitFor(() =>
		expect(host.textContent).toContain("Last result: Some changes conflicted."),
	);
});

it("shows a readable grant expiry and refreshes access after confirmed revocation", async () => {
	const expiresAt = "2026-12-24T09:30:00.000Z";
	mocks.grants.mockResolvedValue([
		{ id: "grant", workspaceId: WORKSPACE, resourceId: RESOURCE, expiresAt },
	]);
	mocks.revoke.mockImplementation(async () => {
		mocks.grants.mockResolvedValue([]);
	});

	const host = await renderCoordinator();
	const expiry = () => host.querySelector(`time[datetime="${expiresAt}"]`);
	await vi.waitFor(() => expect(expiry()?.textContent).toMatch(/2026/));
	expect(expiry()?.textContent).not.toContain(expiresAt);

	await clickButton(host, "Revoke access");
	expect(mocks.revoke).not.toHaveBeenCalled();
	const dialog = document.querySelector('[role="alertdialog"]')!;
	await clickButton(dialog, "Revoke access");
	expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith({ id: "grant" });
	await vi.waitFor(() => expect(expiry()).toBeNull());
});
