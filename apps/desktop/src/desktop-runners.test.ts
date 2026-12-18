/// <reference types="bun-types" />
import { afterAll, expect, mock, test } from "bun:test";
import type { DesktopPanel } from "./desktop-panel";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
Object.defineProperty(process, "platform", { value: "darwin" });
afterAll(() => Object.defineProperty(process, "platform", platform));

const reject = async () => {
	throw new Error("Permission denied");
};
mock.module("electron", () => ({ app: {} }));
mock.module("./cli", () => ({ restartSupervisor: reject }));
mock.module("./runners", () => ({
	pauseRunners: reject,
	removeLoginService: undefined,
	runnersPaused: undefined,
	runnersRunning: undefined,
	startRunners: undefined,
}));
mock.module("./setup-state", () => ({ refreshSetup: undefined }));
mock.module("./setup-tasks", () => ({ resumeTaskEnrollments: undefined }));

const { createDesktopRunners } = await import("./desktop-runners");

test.each([
	["restartRunners", "restart"],
	["pauseAsked", "pause"],
] as const)(
	"%s clears busy and refreshes with the error on rejection",
	async (action, verb) => {
		const notes = { busy: true, lastOutput: "Running…" };
		const refresh = mock(async () => {
			expect(notes).toEqual({
				busy: false,
				lastOutput: `Could not ${verb} runners: Permission denied`,
			});
		});
		const panel = { notes, publish: async () => {}, refresh };
		const runners = createDesktopRunners({
			panel: panel as unknown as DesktopPanel,
			ask: async () => ({ response: 0, checkboxChecked: false }),
		});

		await runners[action]();
		expect(refresh).toHaveBeenCalledTimes(1);
	},
);
