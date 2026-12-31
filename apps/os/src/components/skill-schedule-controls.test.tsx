import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { osQueryKeys } from "@/lib/os-query-options";
import { myCreditsQueryOptions } from "@/lib/query-options/billing";
import {
	SkillDetailSummary,
	useSkillDetailHeader,
} from "./skill-detail-header";
import { AddSkillScheduleDialog } from "./skill-schedule-add-dialog";
import { SkillScheduleDialog } from "./skill-schedule-controls";
import { SkillSchedulePage } from "./skill-schedule-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { listWorkflowSchedules, removeSchedule, updateSchedule } = vi.hoisted(
	() => ({
		listWorkflowSchedules: vi.fn(),
		removeSchedule: vi.fn(),
		updateSchedule: vi.fn(),
	}),
);
vi.mock("@/lib/api", async (load) => {
	const original = await load<typeof import("@/lib/api")>();
	const methods = { listWorkflowSchedules, removeSchedule, updateSchedule };
	const skills = new Proxy(original.osApi.skills, {
		get: (target, key) => Reflect.get(methods, key) ?? Reflect.get(target, key),
	});
	const osApi = new Proxy(original.osApi, {
		get: (target, key) =>
			key === "skills" ? skills : Reflect.get(target, key),
	});
	return { ...original, osApi };
});
vi.mock("@/lib/use-tedi-names", () => ({ useTediNames: () => ({}) }));
vi.mock("@/lib/local-inference", async (load) => ({
	...(await load<typeof import("@/lib/local-inference")>()),
	isLocalSession: () => false,
}));
vi.mock("@/lib/use-os-preferences", async (load) => {
	const original = await load<typeof import("@/lib/use-os-preferences")>();
	return {
		...original,
		useOsOperationalContext: () => ({
			data: {
				authority: { role: "admin", permissions: ["tedis:update"] },
				panelAccess: { myCredits: true },
			},
		}),
	};
});

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
});

it("offers both schedule choices when the organization is below the chat credit estimate", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(myCreditsQueryOptions().queryKey, {
		accountStatus: "trial",
		periodStart: "2026-12-01T00:00:00Z",
		periodEnd: "2027-01-01T00:00:00Z",
		capCredits: null,
		remainingCredits: null,
		usedCredits: 0,
		organizationTooLow: true,
	});
	const skill = {
		id: "skill",
		title: "Daily digest",
		content: "Write the digest.",
		tediId: "tedi",
		lifecycleState: "active",
	} as SkillEntry;
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root?.render(
			<QueryClientProvider client={client}>
				<AddSkillScheduleDialog skill={skill} open close={() => undefined} />
			</QueryClientProvider>,
		),
	);

	const dialog = document.querySelector('[role="dialog"]')!;
	expect(dialog.textContent).toContain("This is a planning estimate");
	expect(dialog.textContent).toContain("a one-off test may still fit");
	expect(dialog.textContent).toContain("Run now in Schedules");
	expect(dialog.textContent).not.toContain("Your credit balance is too low");
	const choices = [...dialog.querySelectorAll("button")].filter((button) =>
		["Save paused", "Add schedule"].includes(button.textContent?.trim() ?? ""),
	);
	expect(choices.map((button) => button.disabled)).toEqual([false, false]);
});

it("saves the displayed time and local weekdays when converting a UTC schedule", async () => {
	updateSchedule.mockResolvedValue({ changed: true });
	const schedule = {
		id: "trigger",
		skillId: "skill",
		cron: "0 8 * * 1-5",
		enabled: true,
		nextFireAt: "2099-01-01T09:00:00Z",
	} as SkillSchedule;
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root?.render(
			<QueryClientProvider client={new QueryClient()}>
				<SkillScheduleDialog
					schedule={schedule}
					timeZone="Europe/Berlin"
					close={() => undefined}
				/>
			</QueryClientProvider>,
		),
	);
	expect(
		document.querySelector<HTMLInputElement>('input[type="time"]')?.value,
	).toBe("09:00");
	const save = [...document.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === "Save",
	);
	await act(async () => save?.click());
	expect(updateSchedule).toHaveBeenCalledExactlyOnceWith({
		id: "skill",
		runsAt: {
			timeZone: "Europe/Berlin",
			times: ["09:00"],
			days: [1, 2, 3, 4, 5],
		},
	});
});

it("shows the tedi pause in Settings and the side panel until the tedi resumes", async () => {
	const skill = {
		id: "skill",
		title: "Daily digest",
		content: "Write the digest.",
		tediId: "tedi",
		lifecycleState: "active",
	} as SkillEntry;
	const schedule = {
		id: "timer",
		skillId: skill.id,
		tediId: skill.tediId,
		cron: "0 8 * * *",
		enabled: true,
		nextFireAt: "2099-01-01T08:00:00Z",
	};
	listWorkflowSchedules.mockResolvedValue({
		schedules: [{ ...schedule, pausedTediName: "My Tedi" }],
	});
	function SidePanel() {
		const { owner, nextRun, pausedTediName } = useSkillDetailHeader(
			skill.id,
			skill,
		);
		return (
			<aside>
				<SkillDetailSummary {...{ skill, owner, nextRun, pausedTediName }} />
			</aside>
		);
	}
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root?.render(
			<QueryClientProvider client={client}>
				<SkillSchedulePage skill={skill} />
				<SidePanel />
			</QueryClientProvider>,
		),
	);
	const row = () => host.querySelector("[data-schedule-row]");
	const panel = host.querySelector("aside");
	await vi.waitFor(() => {
		expect(row()?.textContent).toContain("Paused with My Tedi");
		expect(panel?.textContent).toContain("Paused with My Tedi");
	});
	expect(host.textContent).not.toContain("Next run");
	expect(row()?.querySelector('a[href="/team"]')?.textContent).toBe(
		"Resume it in Team",
	);

	listWorkflowSchedules.mockResolvedValue({ schedules: [schedule] });
	await act(async () => {
		await client.invalidateQueries({ queryKey: osQueryKeys.skillSchedules() });
	});
	await vi.waitFor(() => {
		expect(row()?.textContent).toContain("Next run");
		expect(panel?.querySelector("time")?.dateTime).toBe(schedule.nextFireAt);
	});
	expect(host.textContent).not.toContain("Paused with My Tedi");
});

it("keeps a paused schedule until deletion is confirmed, then refetches Settings", async () => {
	const skill = { id: "skill", title: "Daily digest" } as SkillEntry;
	const schedule: SkillSchedule = {
		id: "timer",
		organizationId: "org",
		skillId: skill.id,
		tediId: "tedi",
		cron: "0 8 * * *",
		enabled: true,
		nextFireAt: "2099-01-01T08:00:00Z",
		params: {},
	};
	listWorkflowSchedules.mockResolvedValue({ schedules: [schedule] });
	updateSchedule.mockImplementation(async () => {
		listWorkflowSchedules.mockResolvedValue({
			schedules: [{ ...schedule, enabled: false }],
		});
		return { skillId: skill.id, scheduleEnabled: false, changed: true };
	});
	removeSchedule.mockImplementation(async () => {
		listWorkflowSchedules.mockResolvedValue({ schedules: [] });
		return { skillId: skill.id, removed: true };
	});
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root?.render(
			<QueryClientProvider client={new QueryClient()}>
				<SkillSchedulePage skill={skill} />
			</QueryClientProvider>,
		),
	);
	async function click(label: string, parent: ParentNode = host) {
		const button = await vi.waitFor(() => {
			const found = [...parent.querySelectorAll("button")].find(
				(candidate) => candidate.textContent?.trim() === label,
			);
			if (!found) throw new Error(`Missing button: ${label}`);
			return found;
		});
		await act(async () => button.click());
	}
	await click("Turn off");
	await vi.waitFor(() => expect(host.textContent).toContain("No runs planned"));
	expect(removeSchedule).not.toHaveBeenCalled();

	await click("Delete schedule");
	await click("Keep schedule", document.body);
	expect(removeSchedule).not.toHaveBeenCalled();
	await click("Delete schedule");
	await click("Delete schedule", document.querySelector('[role="dialog"]')!);
	expect(removeSchedule).toHaveBeenCalledExactlyOnceWith({ id: skill.id });
	await vi.waitFor(() => expect(host.textContent).toContain("No schedule"));
});
