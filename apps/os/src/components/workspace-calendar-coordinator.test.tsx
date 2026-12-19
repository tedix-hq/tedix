import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { CalendarPreview } from "./calendar-preview";
import {
	declaredCalendarTools,
	type BoundCalendarResource,
} from "./calendar-coordinator-readiness";
import { WorkspaceCalendarCoordinator } from "./workspace-calendar-coordinator";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	status: vi.fn(),
	activate: vi.fn(),
	configure: vi.fn(),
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
			configure: (input: unknown) => mocks.configure(input),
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
describe("calendar coordinator privacy and consent", () => {
	it("projects only declared tools into the personal consent review", () => {
		expect(
			declaredCalendarTools(
				"---\ncapabilities:\n  mcp:\n    calendar: [list_events, create_event]\n---\n# Coordinate",
			),
		).toEqual(["list_events", "create_event"]);
	});

	it("renders a private blocker preview without source event IDs or payload JSON", () => {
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
		expect(html).toContain("Agency meetings");
		expect(html).toContain("has not changed any calendar");
		expect(html).toContain("Add Busy blocker");
		expect(html).not.toContain("secret-meeting-id");
		expect(html).not.toContain("private-source-event");
	});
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

it("retries the failed worker list and uses action wording when Save fails", async () => {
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
	mocks.list.mockReset().mockResolvedValue([saved]);
	mocks.status.mockReset().mockResolvedValue({
		configuration: saved,
		monitoring: "active",
		lastReceipt: null,
	});
	mocks.resources.mockResolvedValueOnce({ items: calendars });
	mocks.accounts.mockResolvedValueOnce([]).mockResolvedValueOnce([
		{
			adapter: "google",
			providerId: "google",
			connectionScope: "tenant",
			connectionInstanceId: ACCOUNT,
		},
	]);
	mocks.workers
		.mockClear()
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
	mocks.configure.mockRejectedValueOnce(new Error("Failed to fetch"));
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const button = (label: string) =>
		Array.from(host.querySelectorAll("button")).find(
			(candidate) => candidate.textContent === label,
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceCalendarCoordinator workspaceId={WORKSPACE} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button("Retry")?.disabled).toBe(false));
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"Calendar workers could not be loaded",
		);
		expect(button("Save setup")?.disabled).toBe(true);

		await act(async () => button("Retry")!.click());
		await vi.waitFor(() => expect(button("Save setup")?.disabled).toBe(false));
		expect(button("Retry")).toBeUndefined();
		expect(mocks.workers).toHaveBeenCalledTimes(2);

		await act(async () => button("Save setup")!.click());
		await vi.waitFor(() =>
			expect(host.querySelector('[role="alert"]')?.textContent).toContain(
				"This calendar action could not be completed. Try again.",
			),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it.each(["not_installed", "needs_attention"])(
	"turns on monitoring from %s using the saved review and shows the refreshed status",
	async (monitoring) => {
		const status = {
			configuration,
			monitoring,
			message: "Calendar blocking enabled.",
			lastReceipt: null,
		};
		const updated = { ...configuration, revision: 8 };
		mocks.list.mockReset().mockResolvedValue([configuration]);
		mocks.status.mockReset().mockResolvedValue(status);
		mocks.activate.mockReset().mockImplementation(async () => {
			mocks.status.mockResolvedValue({
				...status,
				configuration: updated,
				monitoring: "active",
			});
			return updated;
		});
		const client = new QueryClient();
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host);
		const monitoringButton = () =>
			Array.from(host.querySelectorAll("button")).find(
				(button) => button.textContent === "Turn on monitoring",
			);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkspaceCalendarCoordinator workspaceId={WORKSPACE} />
					</QueryClientProvider>,
				);
			});
			await vi.waitFor(() => expect(monitoringButton()?.disabled).toBe(false));
			await act(async () => monitoringButton()!.click());
			expect(mocks.activate).toHaveBeenCalledExactlyOnceWith({
				id: configuration.id,
				expectedRevision: configuration.revision,
				actions: ["create"],
			});
			await vi.waitFor(() => {
				expect(host.querySelector('[role="status"]')?.textContent).toContain(
					"incoming changes are monitored",
				);
				expect(monitoringButton()).toBeUndefined();
			});
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
		}
	},
);

it("shows an error when turning on monitoring fails", async () => {
	mocks.list.mockReset().mockResolvedValue([configuration]);
	mocks.status.mockReset().mockResolvedValue({
		configuration,
		monitoring: "not_installed",
		message: "Calendar blocking enabled.",
		lastReceipt: null,
	});
	mocks.activate.mockReset().mockRejectedValue(new Error("Failed to fetch"));
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const monitoringButton = () =>
		Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent === "Turn on monitoring",
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceCalendarCoordinator workspaceId={WORKSPACE} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(monitoringButton()?.disabled).toBe(false));
		await act(async () => monitoringButton()!.click());
		await vi.waitFor(() =>
			expect(host.querySelector('[role="alert"]')?.textContent).toContain(
				"This calendar action could not be completed. Try again.",
			),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("retries a failed status read and shows the last result in plain words", async () => {
	mocks.list.mockReset().mockResolvedValue([configuration]);
	mocks.status
		.mockReset()
		.mockRejectedValueOnce(new Error("Status unavailable"))
		.mockResolvedValue({
			configuration,
			monitoring: "active",
			message: "Calendar blocking enabled.",
			lastReceipt: { outcome: "conflict", mutations: [] },
		});
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const retryButton = () =>
		Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent === "Retry",
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceCalendarCoordinator workspaceId={WORKSPACE} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(retryButton()?.disabled).toBe(false));
		expect(host.textContent).toContain(
			"Monitoring status could not be checked",
		);
		expect(mocks.status).toHaveBeenCalledExactlyOnceWith({
			id: configuration.id,
		});
		await act(async () => retryButton()!.click());
		await vi.waitFor(() => {
			expect(host.textContent).toContain(
				"Last result: Some changes conflicted.",
			);
			expect(retryButton()).toBeUndefined();
		});
		expect(mocks.status).toHaveBeenCalledTimes(2);
		expect(mocks.status).toHaveBeenLastCalledWith({ id: configuration.id });
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("shows a readable grant expiry and revokes only after confirmation", async () => {
	const expiresAt = "2026-12-24T09:30:00.000Z";
	mocks.list.mockReset().mockResolvedValue([]);
	mocks.grants
		.mockReset()
		.mockResolvedValue([
			{ id: "grant", workspaceId: WORKSPACE, resourceId: RESOURCE, expiresAt },
		]);
	mocks.revoke.mockReset().mockResolvedValue({});
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.appendChild(host);
	const root = createRoot(host);
	const button = (label: string) =>
		Array.from(document.querySelectorAll("button")).find(
			(candidate) => candidate.textContent === label,
		);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceCalendarCoordinator workspaceId={WORKSPACE} />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => expect(button("Revoke access")).toBeDefined());
		expect(host.textContent).not.toContain(expiresAt);
		expect(
			host.querySelector(`time[datetime="${expiresAt}"]`)?.textContent,
		).toMatch(/2026/);
		await act(async () => button("Revoke access")!.click());
		await vi.waitFor(() =>
			expect(
				document.querySelector('[role="alertdialog"]')?.textContent,
			).toContain("Revoke access to Calendar access?"),
		);
		expect(mocks.revoke).not.toHaveBeenCalled();
		const confirm = document.querySelector<HTMLButtonElement>(
			'[role="alertdialog"] button:last-of-type',
		)!;
		await act(async () => confirm.click());
		expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith({ id: "grant" });
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
