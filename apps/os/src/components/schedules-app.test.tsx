import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ listAll: vi.fn(), role: "member" }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: mocks.role } },
	}),
}));
vi.mock("./skill-schedule-add-dialog", () => ({
	AddSkillScheduleDialog: ({ open }: { open: boolean }) =>
		open ? <div role="dialog">Schedule setup</div> : null,
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { schedules: { listAll: mocks.listAll } },
		tedis: { list: vi.fn(async () => ({ data: [] })) },
		skills: { listByOrg: vi.fn(async () => ({ entries: [] })) },
		connections: { getConnectionsOverview: vi.fn(async () => ({ rows: [] })) },
	},
}));
import { SchedulesApp } from "./schedules-app";

const row = {
	kind: "skill" as const,
	id: "daily",
	name: "Daily digest",
	source: "Digest skill",
	enabled: true,
	cron: "0 9 * * *",
	nextRunAt: "2099-12-27T09:00:00Z",
	lastResult: {
		status: "failed",
		at: "2099-12-26T09:00:00Z",
		skillRunId: "last-run",
	},
	canManage: false,
};

beforeEach(() => {
	mocks.listAll.mockReset();
	mocks.role = "member";
});

async function mount(items: (typeof row)[]) {
	mocks.listAll.mockResolvedValue({ items, nextPage: null, warnings: [] });
	const node = document.createElement("div");
	document.body.appendChild(node);
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<SchedulesApp />
			</QueryClientProvider>,
		),
	);
	await act(async () => {
		await new Promise((done) => setTimeout(done, 10));
	});
	return {
		node,
		button: (label: string) =>
			[...node.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === label,
			),
		close: async () => {
			await act(async () => root.unmount());
			client.clear();
			node.remove();
		},
	};
}

describe("Schedules empty state", () => {
	it("restores the rows with Clear filters after filtering to zero", async () => {
		const view = await mount([row]);
		await act(async () => view.button("Paused")?.click());
		expect(view.node.textContent).toContain("No schedules match these filters");
		expect(view.node.textContent).not.toContain("Daily digest");
		await act(async () => view.button("Clear filters")?.click());
		expect(view.node.textContent).toContain("Daily digest");
		await view.close();
	});

	it("shows the recorded result and next run on the same row", async () => {
		const view = await mount([row]);
		const result = view.node.querySelector('a[href="/work/runs/last-run"]');
		expect(result?.textContent).toBe("Failed");
		expect(
			result?.closest("tr")?.querySelector(`time[datetime="${row.nextRunAt}"]`),
		).not.toBeNull();
		expect(view.button("Add event trigger")).toBeDefined();
		await view.close();
	});

	it("points to Skills when there are no schedules", async () => {
		const view = await mount([]);
		expect(view.node.textContent).toContain("No schedules yet");
		expect(view.button("Clear filters")).toBeUndefined();
		expect(view.node.querySelector('a[href="/skills"]')).not.toBeNull();
		await view.close();
	});

	it("opens the setup from Schedules for an owner", async () => {
		mocks.role = "owner";
		const view = await mount([row]);
		const button = view.button("Schedule a skill");
		expect(button).toBeDefined();
		await act(async () => button?.click());
		expect(view.node.querySelector('[role="dialog"]')?.textContent).toBe(
			"Schedule setup",
		);
		await view.close();
	});
});
