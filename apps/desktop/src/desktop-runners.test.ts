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
const restartSupervisor =
	mock<() => Promise<{ ok: boolean; output: string }>>(reject);
mock.module("./cli", () => ({ restartSupervisor }));
mock.module("./runners", () => ({
	pauseRunners: reject,
	removeLoginService: undefined,
	startRunners: undefined,
}));
mock.module("./runner-state", () => ({
	runnersPaused: undefined,
	runnersRunning: undefined,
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
		const refresh = mock(async () => {});
		const panel = { notes, publish: async () => {}, refresh };
		const runners = createDesktopRunners({
			panel: panel as unknown as DesktopPanel,
			ask: async () => ({ response: 0, checkboxChecked: false }),
		});

		await runners[action]();
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(notes).toEqual({
			busy: false,
			lastOutput: `Could not ${verb} runners: Permission denied`,
		});
	},
);

test("Resume starts once and clears busy while panel reads are still waiting", async () => {
	const supervisor = Promise.withResolvers<{ ok: boolean; output: string }>();
	const publish = Promise.withResolvers<void>();
	const refresh = Promise.withResolvers<void>();
	restartSupervisor.mockClear();
	restartSupervisor.mockImplementationOnce(() => supervisor.promise);
	const notes = { busy: false, lastOutput: "" };
	const panel = {
		notes,
		publish: () => publish.promise,
		refresh: () => refresh.promise,
	};
	const runners = createDesktopRunners({
		panel: panel as unknown as DesktopPanel,
		ask: async () => ({ response: 0, checkboxChecked: false }),
	});

	const resume = runners.restartRunners();
	try {
		expect(restartSupervisor).toHaveBeenCalledTimes(1);
		expect(runners.restartState.pending).toBe(true);
		await runners.restartRunners();
		expect(restartSupervisor).toHaveBeenCalledTimes(1);

		supervisor.resolve({ ok: true, output: "" });
		await resume;
		expect(runners.restartState).toEqual({ pending: false, error: "" });
		expect(notes).toEqual({ busy: false, lastOutput: "Runners restarted" });
	} finally {
		supervisor.resolve({ ok: true, output: "" });
		publish.resolve();
		refresh.resolve();
		await resume;
	}
});

test("failed panel reads cannot stop Resume or hide the supervisor error from the tray", async () => {
	restartSupervisor.mockClear();
	restartSupervisor.mockImplementationOnce(async () => ({
		ok: false,
		output: "Supervisor exited",
	}));
	const panel = {
		notes: { busy: false, lastOutput: "" },
		publish: async () => {
			throw new Error("Model scan failed");
		},
		refresh: async () => {
			throw new Error("Status read failed");
		},
	};
	const runners = createDesktopRunners({
		panel: panel as unknown as DesktopPanel,
		ask: async () => ({ response: 0, checkboxChecked: false }),
	});

	await runners.restartRunners();
	expect(restartSupervisor).toHaveBeenCalledTimes(1);
	expect(runners.restartState).toEqual({
		pending: false,
		error: "Could not restart runners: Supervisor exited",
	});
	expect(panel.notes.lastOutput).toBe(runners.restartState.error);
});
