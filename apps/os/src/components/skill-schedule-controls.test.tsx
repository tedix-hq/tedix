import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillSchedule } from "@tedix/api-contract/schemas/skill-run-schemas";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { SkillScheduleDialog } from "./skill-schedule-controls";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const updateSchedule = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (load) => {
	const original = await load<typeof import("@/lib/api")>();
	const osApi = new Proxy(original.osApi, {
		get: (client, key) =>
			key === "skills"
				? new Proxy(client.skills, {
						get: (skills, method) =>
							method === "updateSchedule"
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
