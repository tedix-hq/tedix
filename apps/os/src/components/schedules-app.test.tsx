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
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { schedules: { listAll: api.list, cancelTedi: api.cancel } },
		osAppRuntime: { setTriggerEnabled: api.pauseApp, listTriggers: vi.fn() },
		skills: { updateSchedule: api.pauseSkill, listWorkflowSchedules: vi.fn() },
		tedis: { listSchedules: vi.fn() },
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
	} finally {
		await act(async () => root.unmount());
		client.clear();
		node.remove();
	}
});
