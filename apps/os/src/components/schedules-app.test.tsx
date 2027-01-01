import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { setOsFormattingPreferences } from "@/lib/format";

const mocks = vi.hoisted(() => ({
	listAll: vi.fn(),
	updateChat: vi.fn(),
	controlTedi: vi.fn(),
	updateTedi: vi.fn(),
	role: "member",
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: {
			authority: {
				role: mocks.role,
				permissions: mocks.role === "member" ? [] : ["integrations:manage"],
			},
		},
	}),
}));
vi.mock("./skill-schedule-add-dialog", () => ({
	AddSkillScheduleDialog: ({ open }: { open: boolean }) =>
		open ? <div role="dialog">Schedule setup</div> : null,
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: { schedules: mocks },
		tedis: { list: vi.fn(async () => ({ data: [] })), listSchedules: vi.fn() },
		skills: {
			listByOrg: vi.fn(async () => ({ entries: [] })),
			listWorkflowSchedules: vi.fn(),
		},
		workItems: { getById: vi.fn() },
		osAppRuntime: { listTriggers: vi.fn() },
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
} satisfies OsScheduleRow;

beforeEach(() => {
	mocks.listAll.mockReset();
	mocks.updateTedi.mockReset();
	mocks.role = "member";
});

async function mount(items: OsScheduleRow[]) {
	mocks.listAll.mockImplementation(async () => ({
		items: [...items],
		nextPage: null,
		warnings: [],
	}));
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

	it("can isolate active schedules whose last run failed", async () => {
		const view = await mount([
			row,
			{
				...row,
				id: "weekly",
				name: "Weekly digest",
				lastResult: { ...row.lastResult, status: "completed" },
			},
			{ ...row, id: "paused", name: "Paused digest", enabled: false },
		]);
		await act(async () => view.button("Active")?.click());
		await act(async () => view.button("Failed or blocked")?.click());
		expect(view.node.textContent).toContain("Daily digest");
		expect(view.node.textContent).not.toContain("Weekly digest");
		expect(view.node.textContent).not.toContain("Paused digest");
		await view.close();
	});

	it("shows the recorded result and next run on the same row", async () => {
		const view = await mount([row]);
		const result = view.node.querySelector('a[href="/work/runs/last-run"]');
		expect(result?.textContent).toBe("Failed");
		expect(
			result?.closest("tr")?.querySelector(`time[datetime="${row.nextRunAt}"]`),
		).not.toBeNull();
		// The server refuses members an event trigger.
		expect(view.button("Add event trigger")).toBeUndefined();
		await view.close();
	});

	it("shows who a schedule runs for and distinguishes a zero price from a missing price", async () => {
		const view = await mount([
			{
				...row,
				usage: {
					runsFor: "Robin",
					recentRuns: [
						{ at: row.lastResult.at, cost: null },
						{ at: "2099-12-25T09:00:00Z", cost: { credits: 0 } },
					],
				},
			},
			{ ...row, id: "another", name: "Another schedule" },
			{
				kind: "task",
				id: "repeat",
				tediId: "tedi",
				name: "Repeating digest",
				source: "Digest tedi",
				enabled: true,
				cron: null,
				afterDoneDays: 2,
				nextRunAt: row.nextRunAt,
				canManage: false,
				lastResult: { status: "completed", at: row.lastResult.at },
				usage: {
					runsFor: "Sam",
					recentRuns: [{ at: row.lastResult.at, cost: null }],
				},
			},
		]);
		try {
			const schedule = view.node
				.querySelector('a[href="/skills/daily"]')
				?.closest("tr");
			expect(schedule?.textContent).toContain("Runs for Robin");
			expect(schedule?.textContent).toContain("Recent run costs");
			expect(schedule?.textContent).toContain("Not known yet");
			expect(schedule?.textContent).toContain("0 credits");
			const restricted = view.node
				.querySelector('a[href="/skills/another"]')
				?.closest("tr");
			expect(restricted?.textContent).toContain("Another schedule");
			expect(restricted?.textContent).not.toContain("Recent run costs");
			const repeatingTask = view.node
				.querySelector('a[href="/work/items/repeat"]')
				?.closest("tr");
			expect(repeatingTask?.textContent).toContain("Completed");
			expect(repeatingTask?.textContent).toContain("Runs for Sam");
			expect(repeatingTask?.textContent).toContain("Not known yet");
		} finally {
			await view.close();
		}
	});

	it("lists an enabled schedule under Paused while its tedi is paused", async () => {
		const reason = "The tedi was paused when this run was due.";
		const view = await mount([
			{
				...row,
				pausedTediName: "My Tedi",
				lastResult: { ...row.lastResult, status: "skipped", reason },
			},
		]);
		try {
			await act(async () => view.button("Paused")?.click());
			const result = view.node.querySelector('a[href="/work/runs/last-run"]');
			expect(result?.textContent).toBe("Skipped");
			const schedule = result?.closest("tr");
			expect(schedule?.textContent).toContain("Paused with My Tedi");
			expect(schedule?.textContent).toContain(reason);
			expect(
				schedule?.querySelector(`time[datetime="${row.nextRunAt}"]`),
			).toBeNull();
		} finally {
			await view.close();
		}
	});

	it("shows a tedi's job at the time of the zone it was set in", async () => {
		const { lastResult: _, ...job } = row;
		const view = await mount([
			{
				...job,
				kind: "tedi",
				tediId: "11111111-1111-4111-8111-111111111111",
				cron: "0 9 * * 1",
				timeZone: "Asia/Kathmandu",
			},
		]);
		expect(view.node.textContent).toContain(
			"Every Monday at 9:00 AM (Asia/Kathmandu)",
		);
		await view.close();
	});

	it("points to Skills when there are no schedules", async () => {
		const view = await mount([]);
		expect(view.node.textContent).toContain("No schedules yet");
		expect(view.button("Clear filters")).toBeUndefined();
		expect(view.node.querySelector('a[href="/skills"]')).not.toBeNull();
		await view.close();
	});

	it("refreshes the stop date when Keep going succeeds", async () => {
		const { lastResult: _, ...base } = row;
		const job = {
			...base,
			id: "weekly",
			kind: "tedi" as const,
			name: "Weekly check",
			tediId: "11111111-1111-4111-8111-111111111111",
			expiresAt: "2099-12-29T12:00:00Z",
			canManage: true,
			canExtend: true,
		};
		const view = await mount([job]);
		try {
			const date = (at: string) =>
				view.node.querySelector(`time[datetime="${at}"]`);
			expect(date(job.expiresAt)).not.toBeNull();
			const expiresAt = "2100-01-28T12:00:00Z";
			mocks.updateTedi.mockImplementation(async () => {
				mocks.listAll.mockResolvedValue({
					items: [{ ...job, expiresAt }],
					nextPage: null,
					warnings: [],
				});
			});
			const menu = view.node.querySelector<HTMLButtonElement>(
				'button[aria-label="Actions for Weekly check"]',
			);
			await act(async () => menu?.click());
			const keepGoing = [
				...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
			].find((item) => item.textContent?.trim() === "Keep going");
			expect(keepGoing).toBeDefined();
			await act(async () => keepGoing?.click());
			expect(mocks.updateTedi).toHaveBeenCalledWith({
				tediId: job.tediId,
				id: job.id,
				keepGoing: true,
			});
			await vi.waitFor(() => expect(date(expiresAt)).not.toBeNull());
		} finally {
			await view.close();
		}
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

const workspaceId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const chatJob = {
	kind: "chat",
	id: jobId,
	workspaceId,
	conversationId: "talk/one",
	chatDetails: { createdBy: "Scout", conversationTitle: "Release planning" },
	name: "Check the build",
	source: "Workspace",
	enabled: true,
	cron: null,
	repeatMinutes: 60,
	nextRunAt: row.nextRunAt,
	canManage: true,
} satisfies OsScheduleRow;

it("uses the same clock format for a monthly automation and its next run", async () => {
	const nextRunAt = "2099-01-01T06:30:00Z";
	const timeZone = "Europe/Berlin";
	const view = await mount([
		{
			...chatJob,
			repeatMinutes: null,
			calendarRepeat: { frequency: "monthly", day: 1, time: "07:30" },
			nextRunAt,
			timeZone,
		},
	]);
	try {
		for (const [locale, clock] of [
			["en-US", "7:30 AM"],
			["de-DE", "07:30"],
		] as const) {
			act(() =>
				setOsFormattingPreferences({ locale, timezone: "America/Los_Angeles" }),
			);
			expect(view.node.textContent).toContain(
				`On the 1st of each month at ${clock}`,
			);
			expect(
				view.node.querySelector(`time[datetime="${nextRunAt}"]`)?.textContent,
			).toContain(clock);
		}
	} finally {
		await view.close();
		setOsFormattingPreferences({ locale: null, timezone: null });
	}
});

const tediJob = {
	kind: "tedi",
	id: jobId,
	tediId: workspaceId,
	name: "Check the build",
	source: "Scout",
	enabled: true,
	cron: "0 9 * * 1",
	nextRunAt: row.nextRunAt,
	canManage: true,
	canControl: true,
	edit: { message: "Check the build" },
} satisfies OsScheduleRow;

it.each([chatJob, tediJob])(
	"runs, pauses, resumes and edits a $kind job from the row",
	async (job) => {
		const items: OsScheduleRow[] = [job];
		const update = (action: string, text?: string) => {
			items[0] = {
				...items[0]!,
				...(action === "pause" ? { enabled: false, nextRunAt: null } : {}),
				...(action === "resume"
					? { enabled: true, nextRunAt: row.nextRunAt }
					: {}),
				...(action === "run_now"
					? { lastResult: { status: "running", at: null } }
					: {}),
				...(action === "edit" ? { name: text! } : {}),
			};
			return { updated: true };
		};
		mocks.updateChat.mockImplementation(async ({ change }) =>
			update(change.action, change.text),
		);
		mocks.controlTedi.mockImplementation(async ({ action }) => update(action));
		mocks.updateTedi.mockImplementation(async ({ name }) =>
			update("edit", name),
		);
		const view = await mount(items);
		const openAction = async (label: string) => {
			const trigger = view.node.querySelector<HTMLElement>(
				'[aria-label="Actions for Check the build"]',
			)!;
			await act(async () =>
				trigger.dispatchEvent(
					new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
				),
			);
			const action = await vi.waitFor(() => {
				const item = [
					...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
				].find((element) => element.textContent === label);
				expect(item).toBeDefined();
				return item!;
			});
			await act(async () => action.click());
		};
		try {
			if (job.kind === "chat") {
				expect(view.node.querySelector("tbody a")?.getAttribute("href")).toBe(
					`/workspace/${workspaceId}?conversation=talk%2Fone&pane=chat`,
				);
				expect(view.node.querySelector("tbody a")?.textContent).toBe(
					"Release planning",
				);
				expect(view.node.textContent).toContain("Set up by: Scout");
				expect(view.node.textContent).toContain("People with Build access");
			}
			await openAction("Pause");
			await vi.waitFor(() =>
				expect(view.node.querySelector("tbody")?.textContent).toContain(
					job.kind === "chat" ? "No automatic runs while paused." : "Paused",
				),
			);
			await openAction("Resume");
			await vi.waitFor(() =>
				expect(view.node.querySelector("tbody")?.textContent).toContain(
					"Active",
				),
			);
			await openAction("Run now");
			await vi.waitFor(() =>
				expect(view.node.querySelector("tbody")?.textContent).toContain(
					"Running",
				),
			);
			await openAction("Edit");
			const form = document.querySelector<HTMLFormElement>(
				'[role="dialog"] form',
			)!;
			if (job.kind === "chat") {
				expect(form.textContent).toContain(
					"Previous results stay in the original chat",
				);
			}
			const field = form.querySelector<HTMLInputElement | HTMLTextAreaElement>(
				job.kind === "tedi" ? '[name="name"]' : '[name="message"]',
			)!;
			field.value = "Check the release";
			await act(async () => form.requestSubmit());
			await vi.waitFor(() =>
				expect(view.node.querySelector("tbody")?.textContent).toContain(
					"Check the release",
				),
			);
		} finally {
			await view.close();
		}
	},
);

it("does not offer job actions to a reader", async () => {
	const view = await mount([
		{ ...chatJob, canManage: false },
		{ ...tediJob, canManage: false },
	]);
	try {
		expect(view.node.querySelectorAll("tbody tr")).toHaveLength(2);
		expect(
			view.node.querySelector('[aria-label="Actions for Check the build"]'),
		).toBeNull();
	} finally {
		await view.close();
	}
});
