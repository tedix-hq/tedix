import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { DesktopSettingsSections } from "./desktop-settings";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];

function panelState(patch: Partial<PanelState> = {}): PanelState {
	return {
		status: {
			cliFound: true,
			cliVersion: "1.0.0",
			runners: [],
			machineName: "Test Mac",
			machineWrite: false,
			notes: [],
			activeRuns: 0,
			activeTasks: [],
			machineToolsUp: true,
			machineToolsEvent: "",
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
				devin: false,
				opencode: false,
			},
			appIcons: {},
			looking: false,
			chatConnected: {},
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
		},
		...patch,
	};
}

function fakeShell(state = panelState()): DesktopShellApi {
	return {
		pickAccount: vi.fn(async () => {}),
		state: vi.fn(async () => state),
		set: vi.fn(async () => {}),
		action: vi.fn(async () => {}),
		setup: vi.fn(async () => {}),
		copy: vi.fn(async () => {}),
		open: vi.fn(async () => {}),
		openWork: vi.fn(async () => {}),
		openOs: vi.fn(async () => {}),
		openAtLogin: vi.fn(async () => {}),
		onState: vi.fn(() => {}),
		restartRunner: vi.fn(async () => {}),
		appearance: vi.fn(async () => {}),
	};
}

function render(
	section: "this-mac" | "coding-tools" = "this-mac",
): HTMLElement {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(<DesktopSettingsSections section={section} />);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 6; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	delete window.tedixShell;
});

describe("DesktopSettingsSections", () => {
	it("renders nothing in a plain browser", async () => {
		const container = render();
		await flush();
		expect(container.textContent).toBe("");
	});

	it("separates machine settings from coding tools while sharing one bridge listener", async () => {
		const shell = fakeShell();
		window.tedixShell = shell;
		const mac = render();
		const tools = render("coding-tools");
		await flush();
		expect(mac.textContent).toContain("Machine settings");
		expect(mac.textContent).toContain("Check for updates");
		expect(tools.textContent).toContain("Check for tools");
		expect(tools.textContent).toContain("Get help");
		expect(tools.textContent).not.toContain("Change Tedix access");
		expect(shell.onState).toHaveBeenCalledTimes(1);
	});

	it("opens browser consent from This Mac while the existing sign-in is active", async () => {
		const shell = fakeShell();
		window.tedixShell = shell;
		const container = render();
		await flush();
		const button = [...container.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Change Tedix access",
		);
		expect(button).toBeDefined();
		await act(async () => button?.click());
		expect(shell.setup).toHaveBeenCalledWith("sign-in", undefined);
	});

	it("adds organizations in This Mac and selects which organization's runners to edit", async () => {
		const state = panelState();
		state.setup.organizationProfiles = [
			{ id: "org_acme", name: "acme" },
			{ id: "org_sample", name: "sample" },
		];
		state.status.runners = state.setup.organizationProfiles.map(
			({ id }, index) => ({
				index,
				organization: id,
				executor: "codex",
				enabled: true,
				running: true,
				online: true,
			}),
		);
		const shell = fakeShell(state);
		window.tedixShell = shell;
		const mac = render();
		const tools = render("coding-tools");
		await flush();
		expect(mac.textContent).toContain("acme · Codex");
		expect(mac.textContent).toContain("sample · Codex");
		const add = [...mac.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Add organization",
		);
		const picker = tools.querySelector("select")!;
		await act(async () => {
			add?.click();
			picker.value = "org_sample";
			picker.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(shell.setup).toHaveBeenCalledWith("add-organization", undefined);
		expect(shell.setup).toHaveBeenCalledWith(
			"select-organization",
			"org_sample",
		);
	});

	it("keeps local recovery beside the runner history links", async () => {
		window.tedixShell = fakeShell(
			panelState({
				status: {
					...panelState().status,
					activeRuns: 2,
					activeTasks: [
						{
							itemId: "00000000-0000-4000-8000-000000000001",
							title: "Fix the flake",
							executor: "codex",
							phase: "running",
							startedAt: Date.now() - 60_000,
						},
					],
					runners: [
						{
							index: 0,
							executor: "codex",
							organization: "org_acme",
							enabled: true,
							running: true,
						},
					],
				},
			}),
		);
		const container = render();
		await flush();
		expect(container.textContent).toContain("Runner history");
		expect(container.textContent).toContain("Fix the flake");
		const links = [...container.querySelectorAll("button")].map((button) =>
			button.textContent?.trim(),
		);
		expect(links).toContain("Machines");
		expect(links).toContain("Work");
		expect(links).toContain("Open");
	});
});
