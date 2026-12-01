import { describe, expect, it } from "vite-plus/test";
import type { PanelState, RunnerRow, ToolRow } from "./desktop-shell";
import {
	plainUsage,
	runnerAttentionRows,
	tasksToggleCommand,
	tedixAccountSummary,
	toolView,
	versionItem,
} from "./desktop-panel";

function makeState(patch: {
	setup?: Partial<PanelState["setup"]>;
	status?: Partial<PanelState["status"]>;
	app?: Partial<PanelState["app"]>;
}): PanelState {
	return {
		status: {
			cliFound: true,
			cliVersion: "1.0.0",
			runners: [],
			machineName: "This Mac",
			machineWrite: false,
			notes: [],
			activeRuns: 0,
			activeTasks: [],
			machineToolsUp: true,
			machineToolsEvent: "",
			...patch.status,
		},
		setup: {
			cli: { kind: "included", version: "1.0.0", canRestore: false },
			app: {
				state: "in",
				name: "Ada",
				email: "ada@example.com",
				waiting: false,
			},
			signedIn: true,
			reach: "ok",
			reachDetail: "",
			organization: "org_acme",
			tools: [],
			report: "",
			sessionProjects: [],
			sessionsChosen: true,
			repo: "",
			steps: {},
			open: false,
			desktopApps: {
				chatgpt: false,
				claude: false,
				cursor: false,
				antigravity: false,
				devin: false,
				opencode: false,
			},
			appIcons: {},
			looking: false,
			...patch.setup,
		},
		summary: "",
		lastOutput: "",
		helpNote: "",
		busy: false,
		app: {
			version: "1.2.3",
			paused: false,
			onBattery: false,
			running: true,
			update: { kind: "idle", text: "" },
			appearance: "system",
			localWorkspace: false,
			...patch.app,
		},
	};
}

function makeRunner(patch: Partial<RunnerRow>): RunnerRow {
	return {
		index: 0,
		executor: "codex",
		organization: "org_acme",
		enabled: true,
		running: true,
		...patch,
	};
}

function makeTool(patch: Partial<ToolRow>): ToolRow {
	return {
		id: "codex",
		name: "Codex",
		executor: "codex",
		found: "found",
		tedix: "added",
		version: "1.0.0",
		enabled: true,
		connection: "signed-in",
		account: "signed-in",
		desktop: true,
		bothInstalled: false,
		readVerified: true,
		hookTrust: "trusted",
		canAdd: true,
		canSignIn: true,
		canSignInAccount: true,
		note: "",
		...patch,
	};
}

describe("versionItem", () => {
	it("offers Restart to update while an app update is ready", () => {
		const item = versionItem(makeState({ app: { updateReady: "1.3.0" } }));
		expect(item.title).toBe("Tedix 1.2.3");
		expect(item.sub).toContain("Update ready");
		expect(item.controls[0]).toMatchObject({
			label: "Restart to update",
			command: { type: "panel", name: "apply-update" },
		});
	});

	it("offers Try again after a failed update and Go back for a failed CLI swap", () => {
		const item = versionItem(
			makeState({
				app: { update: { kind: "failed", text: "" }, updateFailure: "boom" },
				setup: {
					cli: {
						kind: "own",
						version: "0.9.0",
						canRestore: true,
						other: "/usr/local/bin/tedix",
						update: { ok: false, text: "failed", at: 0 },
					},
				},
			}),
		);
		expect(item.tone).toBe("bad");
		expect(item.sub).toBe("boom");
		expect(item.controls.map((control) => control.label)).toEqual([
			"Try again",
			"Go back",
		]);
		expect(item.controls[1]?.command).toEqual({
			type: "panel",
			name: "cli-back",
		});
	});
});

describe("tasksToggleCommand", () => {
	it("routes an unsigned-in enable through run-tasks and a known runner through set", () => {
		const tool = makeTool({});
		const state = makeState({
			setup: { signedIn: false },
			status: { runners: [makeRunner({ index: 2 })] },
		});
		expect(tasksToggleCommand(state, tool, true)).toEqual({
			type: "setup",
			action: "run-tasks",
			id: "codex",
		});
		expect(
			tasksToggleCommand(
				makeState({ status: { runners: [makeRunner({ index: 2 })] } }),
				tool,
				false,
			),
		).toEqual({ type: "set", index: 2, key: "enabled", value: false });
	});

	it("returns nothing when turning off a tool with no runner", () => {
		expect(
			tasksToggleCommand(makeState({}), makeTool({}), false),
		).toBeUndefined();
	});
});

describe("plainUsage", () => {
	it("keeps only the used-percent windows a person can act on", () => {
		expect(
			plainUsage(
				"Codex plan pro · 5h: 8% used, resets Nov 30 · Weekly: 42% used",
				"Codex",
			),
		).toBe(
			"8% of 5-hour limit used · resets Nov 30 · 42% of weekly limit used",
		);
		expect(plainUsage("Codex plan pro, no limits", "Codex")).toBe("");
	});
});

describe("runnerAttentionRows", () => {
	it("reports a runner problem and a long-idle runner, nothing else", () => {
		const now = Date.now();
		const rows = runnerAttentionRows(
			{
				runners: [
					makeRunner({ executor: "codex", problem: "  crashed  " }),
					makeRunner({
						index: 1,
						executor: "claude-code",
						startedAt: now - 60 * 60_000,
					}),
					makeRunner({
						index: 2,
						executor: "devin",
						startedAt: now - 60_000,
					}),
					makeRunner({ index: 3, executor: "cursor", enabled: false }),
				],
				activeTasks: [],
			},
			false,
			{ codex: "Codex", "claude-code": "Claude Code", devin: "Devin" },
			now,
		);
		expect(rows.map((row) => row.title)).toEqual(["Codex", "Claude Code"]);
		expect(rows[0]?.sub).toBe("crashed");
		expect(rows[1]?.sub).toContain("No task picked up");
	});
});

describe("tedixAccountSummary", () => {
	it("flags a different Tedix account only when both are emails", () => {
		expect(
			tedixAccountSummary("other@example.com", "ada@example.com").mismatch,
		).toBe(true);
		expect(tedixAccountSummary("opaque-id", "ada@example.com").mismatch).toBe(
			false,
		);
		expect(tedixAccountSummary(undefined, "ada@example.com").text).toBe(
			"Tedix account: not checked",
		);
	});
});

describe("toolView", () => {
	it("asks a signed-out agent to sign in before it can take tasks", () => {
		const tool = makeTool({ account: "signed-out" });
		const view = toolView(makeState({ setup: { tools: [tool] } }), tool);
		expect(view.ready).toBe(false);
		expect(view.action?.command).toEqual({
			type: "setup",
			action: "account-sign-in",
			id: "codex",
		});
	});
});
