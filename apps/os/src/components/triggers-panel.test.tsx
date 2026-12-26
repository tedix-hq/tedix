import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { setOsFormattingPreferences } from "@/lib/format";
import { skillSchedulesQueryOptions } from "@/lib/query-options/skills";
import { SKILLS_PAGE_SIZE } from "@/lib/skills-search";
import { TriggersPanel } from "./triggers-panel";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const { runWorkflow, updateSchedule } = vi.hoisted(() => ({
	runWorkflow: vi.fn(),
	updateSchedule: vi.fn(),
}));
vi.mock("@/lib/api", async (load) => {
	const original = await load<typeof import("@/lib/api")>();
	const osApi = new Proxy(original.osApi, {
		get: (client, key) =>
			key === "skills"
				? new Proxy(client.skills, {
						get: (skills, method) =>
							method === "runWorkflow"
								? runWorkflow
								: method === "updateSchedule"
									? updateSchedule
									: Reflect.get(skills, method),
					})
				: Reflect.get(client, key),
	});
	return { ...original, osApi };
});

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	document.body.replaceChildren();
	runWorkflow.mockReset();
	updateSchedule.mockReset();
	setOsFormattingPreferences({ locale: null, timezone: null });
});

async function renderTriggers(cron = "0 9 * * *") {
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	client.setQueryData(
		skillSchedulesQueryOptions({
			limit: SKILLS_PAGE_SIZE,
			offset: 0,
			query: undefined,
		}).queryKey,
		{
			schedules: [
				{
					id: "trigger",
					organizationId: "org",
					skillId: "skill",
					skillTitle: "Example skill",
					lifecycleState: "active",
					tediId: "tedi",
					params: { source: "schedule" },
					cron,
					enabled: true,
					nextFireAt: "2099-01-01T09:00:00Z",
				},
			],
			total: 1,
			offset: 0,
			limit: SKILLS_PAGE_SIZE,
			nextOffset: null,
		},
	);
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root?.render(
			<QueryClientProvider client={client}>
				<TriggersPanel />
			</QueryClientProvider>,
		),
	);
}

async function click(label: string) {
	const button = Array.from(document.querySelectorAll("button")).find(
		(candidate) => candidate.textContent?.trim() === label,
	);
	if (!button) throw new Error(`Button not found: ${label}`);
	await act(async () => button.click());
}

it("starts an ordinary skill without destructive confirmation", async () => {
	runWorkflow.mockResolvedValue({ deduplicated: false });
	await renderTriggers();
	await click("Run now");

	await act(async () =>
		vi.waitFor(() =>
			expect(document.body.textContent).toContain("Run started."),
		),
	);
	expect(runWorkflow).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ confirmDestructive: false }),
	);
	expect(document.querySelector('[role="alertdialog"]')).toBeNull();
});

it("sends destructive confirmation only after acceptance, never after cancelling", async () => {
	runWorkflow.mockImplementation(async ({ confirmDestructive }) => {
		if (confirmDestructive) return { deduplicated: false };
		throw { code: "PRECONDITION_FAILED", data: { skillRevision: 7 } };
	});
	await renderTriggers();
	await click("Run now");
	expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
	expect(runWorkflow).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ confirmDestructive: false }),
	);
	await click("Cancel");
	expect(runWorkflow).toHaveBeenCalledTimes(1);

	await click("Run now");
	expect(runWorkflow).toHaveBeenCalledTimes(2);
	await click("Run skill");
	expect(runWorkflow).toHaveBeenCalledTimes(3);
	expect(runWorkflow).toHaveBeenLastCalledWith({
		...runWorkflow.mock.calls[1]?.[0],
		confirmDestructive: true,
		expectedSkillRevision: 7,
	});
});

it("saves the displayed time and local weekdays when converting a UTC schedule", async () => {
	setOsFormattingPreferences({ locale: "en-GB", timezone: "Europe/Berlin" });
	updateSchedule.mockResolvedValue({ changed: true });
	await renderTriggers("0 8 * * 1-5");
	await click("Change time");
	expect(
		document.querySelector<HTMLInputElement>('input[type="time"]')?.value,
	).toBe("09:00");
	await click("Save");
	expect(updateSchedule).toHaveBeenCalledExactlyOnceWith({
		id: "skill",
		runsAt: {
			timeZone: "Europe/Berlin",
			times: ["09:00"],
			days: [1, 2, 3, 4, 5],
		},
	});
});
