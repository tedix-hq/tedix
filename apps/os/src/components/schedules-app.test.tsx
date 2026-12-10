import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	cancel: vi.fn(),
	pauseApp: vi.fn(),
	pauseSkill: vi.fn(),
	removeSkill: vi.fn(),
	tedis: vi.fn(),
	skills: vi.fn(),
	overview: vi.fn(),
	createTrigger: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { schedules: { listAll: api.list, cancelTedi: api.cancel } },
		osAppRuntime: { setTriggerEnabled: api.pauseApp, listTriggers: vi.fn() },
		skills: {
			updateSchedule: api.pauseSkill,
			removeSchedule: api.removeSkill,
			listWorkflowSchedules: vi.fn(),
			listByOrg: api.skills,
		},
		tedis: {
			listSchedules: vi.fn(),
			list: api.tedis,
			createEventTrigger: api.createTrigger,
		},
		connections: { getConnectionsOverview: api.overview },
	},
}));

import { SchedulesApp } from "./schedules-app";

it("lists the three schedule types together and refreshes after pausing an app and deleting a reminder", async () => {
	const base = { enabled: true, canManage: true, cron: null, nextRunAt: null };
	let rows: OsScheduleRow[] = [
		{
			...base,
			kind: "tedi",
			id: "reminder",
			tediId: "tedi-id",
			name: "Check the agenda",
			source: "Tedi",
		},
		{
			...base,
			kind: "skill",
			id: "skill-id",
			name: "Weekly summary",
			source: "Skill",
		},
		{
			...base,
			kind: "app",
			id: "refresh",
			workspaceId: "workspace-id",
			gadgetId: "app-id",
			name: "Morning refresh",
			source: "Inbox",
		},
	];
	api.list.mockImplementation(async () => ({
		items: rows,
		nextPage: null,
		warnings: [],
	}));
	api.pauseApp.mockImplementation(async () => {
		rows = rows.map((row) =>
			row.kind === "app" ? { ...row, enabled: false } : row,
		);
		return { enabled: false };
	});
	api.cancel.mockImplementation(async () => {
		rows = rows.filter((row) => row.kind !== "tedi");
		return { removed: true };
	});
	api.removeSkill.mockImplementation(async () => {
		rows = rows.filter((row) => row.kind !== "skill");
		return { skillId: "skill-id", removed: true };
	});
	const node = document.createElement("div");
	document.body.appendChild(node);
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const row = (label: string) =>
		[...node.querySelectorAll("tbody tr")].find((element) =>
			element.textContent?.includes(label),
		);
	const click = async (button: HTMLElement | undefined | null) => {
		expect(button).toBeTruthy();
		await act(async () => button!.click());
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<SchedulesApp />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => expect(row("Morning refresh")).toBeTruthy());
		expect(row("Weekly summary")).toBeTruthy();
		expect(row("Check the agenda")).toBeTruthy();
		await click(row("Morning refresh")?.querySelector("button"));
		expect(api.pauseApp).toHaveBeenCalledWith({
			workspaceId: "workspace-id",
			gadgetId: "app-id",
			triggerId: "refresh",
			enabled: false,
		});
		await vi.waitFor(() =>
			expect(row("Morning refresh")?.textContent).toContain("Paused"),
		);
		await click(row("Check the agenda")?.querySelector("button"));
		expect(api.cancel).not.toHaveBeenCalled();
		await click(
			[...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Delete schedule",
			),
		);
		expect(api.cancel).toHaveBeenCalledWith({
			tediId: "tedi-id",
			id: "reminder",
		});
		await vi.waitFor(() => expect(row("Check the agenda")).toBeUndefined());
		const deleteButton = [
			...(row("Weekly summary")?.querySelectorAll("button") ?? []),
		].find((button) => button.textContent === "Delete");
		await click(deleteButton);
		expect(api.removeSkill).not.toHaveBeenCalled();
		await click(
			[...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Delete schedule",
			),
		);
		expect(api.removeSkill).toHaveBeenCalledWith({ id: "skill-id" });
		await vi.waitFor(() => expect(row("Weekly summary")).toBeUndefined());
	} finally {
		await act(async () => root.unmount());
		client.clear();
		node.remove();
	}
});

it("narrows loaded rows by type and status and offers Load more", async () => {
	const base = { canManage: false, nextRunAt: null, source: "x" };
	api.list.mockImplementation(async () => ({
		items: [
			{
				...base,
				kind: "skill",
				id: "a",
				name: "Alpha",
				enabled: true,
				cron: "0 9 * * 1-5",
			},
			{
				...base,
				kind: "skill",
				id: "b",
				name: "Beta",
				enabled: false,
				cron: null,
			},
			{
				...base,
				kind: "tedi",
				id: "c",
				tediId: "t",
				name: "Gamma",
				enabled: true,
				cron: null,
			},
		] satisfies OsScheduleRow[],
		nextPage: 1,
		warnings: [],
	}));
	const node = document.createElement("div");
	document.body.appendChild(node);
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<SchedulesApp />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => expect(node.textContent).toContain("Alpha"));
		expect(node.textContent).toContain("Every weekday at 9:00 AM UTC");
		const press = async (label: string) =>
			act(async () =>
				[...node.querySelectorAll<HTMLElement>("button")]
					.find((b) => b.textContent === label)!
					.click(),
			);
		await press("Skill");
		await press("Paused");
		expect(node.textContent).toContain("Beta");
		expect(node.textContent).not.toContain("Alpha");
		expect(node.textContent).not.toContain("Gamma");
		expect(node.textContent).toContain("Load more");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		node.remove();
	}
});

it("creates a pull request trigger from the form and shows the server message when it is refused", async () => {
	const tediId = "11111111-1111-4111-8111-111111111111";
	const accountId = "22222222-2222-4222-8222-222222222222";
	api.list.mockResolvedValue({ items: [], nextPage: null, warnings: [] });
	api.tedis.mockResolvedValue({
		data: [{ id: tediId, name: "reviewer", displayName: "Reviewer" }],
		pagination: {},
	});
	api.skills.mockResolvedValue({
		entries: [{ id: "skill-1", title: "Review PR", revision: 3 }],
		total: 1,
	});
	api.overview.mockResolvedValue({
		rows: [
			{
				provider: { appId: "github", name: "GitHub" },
				connectionInstanceId: accountId,
				instanceLabel: "acme",
			},
			{
				provider: { appId: "slack", name: "Slack" },
				connectionInstanceId: "x",
			},
		],
	});
	api.createTrigger
		.mockRejectedValueOnce(new Error("Repository is not reachable"))
		.mockResolvedValueOnce({ id: "trigger" });
	const node = document.createElement("div");
	document.body.appendChild(node);
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const press = async (label: string) =>
		act(async () =>
			[...document.querySelectorAll<HTMLElement>("button")]
				.find((b) => b.textContent === label)!
				.click(),
		);
	const fill = async (control: string, value: string) =>
		act(async () => {
			const el = [...document.querySelectorAll("label")]
				.find((l) => l.textContent?.startsWith(control))!
				.querySelector<HTMLInputElement | HTMLSelectElement>("select,input")!;
			const proto =
				el instanceof HTMLSelectElement
					? HTMLSelectElement.prototype
					: HTMLInputElement.prototype;
			Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
			el.dispatchEvent(
				new Event(el instanceof HTMLSelectElement ? "change" : "input", {
					bubbles: true,
				}),
			);
		});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<SchedulesApp />
				</QueryClientProvider>,
			),
		);
		await press("New trigger");
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Reviewer"),
		);
		await fill("Tedi", tediId);
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Review PR"),
		);
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("GitHub · acme"),
		);
		expect(document.body.textContent).not.toContain("Slack ·");
		await vi.waitFor(() =>
			expect(document.querySelectorAll("option").length).toBeGreaterThan(5),
		);
		await fill("Account", accountId);
		await fill("Repository", "acme/website");
		await fill("Workflow", "skill-1");
		await press("Create trigger");
		expect(api.createTrigger).toHaveBeenCalledWith({
			tediId,
			skillId: "skill-1",
			skillRevision: 3,
			connectionInstanceId: accountId,
			event: "pull_request_opened",
			providerId: "github",
			repository: "acme/website",
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Repository is not reachable",
			),
		);
		await press("Create trigger");
		await vi.waitFor(() =>
			expect(document.body.textContent).not.toContain("Create trigger"),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		node.remove();
	}
});
