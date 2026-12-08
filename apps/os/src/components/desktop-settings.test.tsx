import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { DesktopSettingsSections } from "./desktop-settings";

/** The person's organization list, as the directory returns it. */
let directory: {
	org: {
		organizationId: string;
		slug: string;
		name: string;
		descopeTenantId: string | null;
	};
}[] = [];
vi.mock("@/lib/os-query-options", () => ({
	myWorkspacesDirectoryQueryOptions: () => ({
		queryKey: ["directory"],
		queryFn: async () => ({ data: directory }),
	}),
}));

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
				antigravity: false,
				devin: false,
				opencode: false,
			},
			appIcons: {},
			looking: false,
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
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<DesktopSettingsSections section={section} />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

async function openDisclosure(container: HTMLElement, label: string) {
	const disclosure = [...container.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === label,
	);
	expect(disclosure?.getAttribute("aria-expanded")).toBe("false");
	await act(async () => disclosure?.click());
	expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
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
	directory = [];
});

describe("DesktopSettingsSections", () => {
	it("renders nothing in a plain browser", async () => {
		const container = render();
		await flush();
		expect(container.textContent).toBe("");
	});

	it("keeps advanced task options behind one disclosure while sharing one bridge listener", async () => {
		const shell = fakeShell();
		window.tedixShell = shell;
		const mac = render();
		const tools = render("coding-tools");
		await flush();
		expect(mac.textContent).toContain("Check for updates");
		expect(tools.textContent).toContain("Set up Thread host on this Mac");
		expect(tools.textContent).not.toContain("Advanced");
		expect(mac.textContent).not.toContain("Choose agents and models");
		expect(mac.textContent).not.toContain("Try a sample organization");
		await openDisclosure(mac, "Advanced");
		expect(mac.textContent).toContain("Get help");
		expect(mac.textContent).toContain("Try a sample organization");
		const edit = [...mac.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Edit in Settings",
		);
		expect(edit).toBeDefined();
		await act(async () => edit?.click());
		expect(shell.openOs).toHaveBeenCalledWith("/account/settings/routing");
		expect(tools.textContent).not.toContain("Change Tedix access");
		expect(shell.onState).toHaveBeenCalledTimes(1);
	});

	it("shows the Claude Max weekly percentage on the desktop runner row", async () => {
		const state = panelState();
		state.setup.organizationProfiles = [{ id: "org_acme", name: "Acme" }];
		state.status.runners.push({
			index: 0,
			executor: "claude-code",
			organization: "org_acme",
			enabled: true,
			running: true,
			online: true,
			planUsage: {
				source: "sdk",
				observedAt: Date.now(),
				plan: "max",
				windows: [
					{ name: "5-hour", usedPercent: 2, durationMinutes: 300 },
					{ name: "Weekly", usedPercent: 48.75, durationMinutes: 10080 },
				],
			},
		});
		window.tedixShell = fakeShell(state);
		const container = render();
		await flush();
		await openDisclosure(container, "Advanced");
		expect(container.textContent).toContain(
			"Acme · Claude CodeOnline · Claude Max weekly usage · 48.75% used",
		);
	});

	it("advances the thread-host checklist from download through approval to ready", async () => {
		const state = panelState();
		state.setup.threadHostName = "Example Host";
		const shell = fakeShell(state);
		let publish!: (state: PanelState) => void;
		shell.onState = (listener) => {
			publish = listener;
		};
		window.tedixShell = shell;
		const container = render("coding-tools");
		await flush();
		const button = (label: string) =>
			[...container.querySelectorAll("button")].find(
				(item) => item.textContent?.trim() === label,
			);
		expect(button("Download Example Host")).toBeDefined();
		await act(async () => button("Download Example Host")?.click());
		expect(shell.open).toHaveBeenCalledWith("install-thread-host");

		state.setup.desktopApps["thread-host"] = true;
		state.setup.tools.push({
			id: "thread-host",
			name: "Example Host",
			executor: "thread-host",
			found: "found",
			tedix: "added",
			version: "0.1.13",
			enabled: true,
			connection: "signed-in",
			account: "signed-in",
			desktop: true,
			bothInstalled: false,
			readVerified: true,
			hookTrust: "none",
			canAdd: false,
			canSignIn: true,
			canSignInAccount: false,
			note: "",
		});
		act(() => publish({ ...state }));
		expect(button("Enable tasks")).toBeDefined();
		await act(async () => button("Enable tasks")?.click());
		expect(shell.setup).toHaveBeenCalledWith("run-tasks", "thread-host");

		state.setup.steps["run:thread-host"] = {
			approval: true,
			address: "https://example.com/approval",
		};
		act(() => publish({ ...state }));
		expect(container.textContent).toContain("Waiting for approval.");
		expect(container.textContent).not.toContain("Ready to receive tasks.");
		expect(button("Open approval")).toBeDefined();

		delete state.setup.steps["run:thread-host"];
		state.status.runners.push({
			index: 0,
			executor: "thread-host",
			organization: state.setup.organization,
			enabled: true,
			running: true,
			online: true,
		});
		act(() => publish({ ...state }));
		expect(container.textContent).toContain("Ready to receive tasks.");
		expect(button("Open approval")).toBeUndefined();
	});

	it("offers host sign-in even when an older desktop reports chat grants and a task setup failed", async () => {
		const state = panelState();
		Object.assign(state.setup, {
			chatConnected: { claude: true, chatgpt: true },
		});
		state.setup.desktopApps.claude = true;
		state.setup.desktopApps.chatgpt = true;
		state.setup.tools = [
			{
				id: "claude",
				name: "Claude Code",
				executor: "claude-code",
				found: "found",
				tedix: "added",
				version: "1.0.0",
				enabled: true,
				connection: "signed-out",
				account: "signed-in",
				desktop: true,
				bothInstalled: false,
				readVerified: true,
				hookTrust: "trusted",
				canAdd: false,
				canSignIn: true,
				canSignInAccount: true,
				note: "",
			},
		];
		state.setup.steps["run:claude-code"] = { error: "Task setup failed." };
		const shell = fakeShell(state);
		window.tedixShell = shell;
		const container = render("coding-tools");
		await flush();
		expect(container.textContent).not.toContain("Connected. You can use Tedix");
		expect(container.textContent).not.toContain("Open Plugins");
		await openDisclosure(container, "Connect more apps");
		const buttons = [...container.querySelectorAll("button")];
		for (const label of ["Sign in", "Open Connectors", "Open Plugins"]) {
			const button = buttons.find((item) => item.textContent?.trim() === label);
			expect(button).toBeDefined();
			await act(async () => button?.click());
		}
		expect(shell.setup).toHaveBeenCalledWith("connect", "claude");
		expect(shell.open).toHaveBeenCalledWith("claude-connectors");
		expect(shell.open).toHaveBeenCalledWith("chatgpt-plugins");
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

	it("names organizations the desktop app knows only by sign-in id", async () => {
		const state = panelState();
		state.setup.organization = "1c63de68-1513-44e9-bba9-749a48ba4d09";
		state.setup.organizationProfiles = [
			{ id: state.setup.organization, name: state.setup.organization },
			{ id: "personal_U39z24M4F456", name: "personal_U39z24M4F456" },
		];
		directory = [
			{
				org: {
					organizationId: "o-1",
					slug: "acme",
					name: "Acme Robotics",
					descopeTenantId: state.setup.organization,
				},
			},
		];
		window.tedixShell = fakeShell(state);
		const tools = render("coding-tools");
		await flush();
		const picker = tools.querySelector<HTMLElement>(
			'[aria-label="Organization for tasks"]',
		)!;
		expect(picker.textContent).toContain("Acme Robotics");
		await act(async () => picker.click());
		const options = [...document.querySelectorAll('[role="option"]')].map(
			(option) => option.textContent,
		);
		expect(options).toEqual(["Acme Robotics", "Personal"]);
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
		await openDisclosure(mac, "Advanced");
		expect(mac.textContent).toContain("acme · Codex");
		expect(mac.textContent).toContain("sample · Codex");
		const add = [...mac.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Add organization",
		);
		const picker = tools.querySelector<HTMLElement>(
			'[aria-label="Organization for tasks"]',
		)!;
		await act(async () => {
			add?.click();
			picker.click();
		});
		const option = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((item) => item.textContent?.includes("sample"));
		await act(async () => {
			option?.click();
		});
		expect(shell.setup).toHaveBeenCalledWith("add-organization", undefined);
		expect(shell.setup).toHaveBeenCalledWith(
			"select-organization",
			"org_sample",
		);
	});

	it("keeps active tasks visible and moves task history under Advanced", async () => {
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
		expect(container.textContent).toContain("Fix the flake");
		expect(container.textContent).not.toContain("Task history");
		await openDisclosure(container, "Advanced");
		expect(container.textContent).toContain("Task history");
		const links = [...container.querySelectorAll("button")].map((button) =>
			button.textContent?.trim(),
		);
		expect(links).toContain("Computers");
		expect(links).toContain("Work");
		expect(links).toContain("Open");
	});
	it("enables tasks through approval and waits for the target Mac runner's heartbeat", async () => {
		const state = panelState();
		state.setup.organizationProfiles = [{ id: "org_acme", name: "acme" }];
		state.setup.tools = [
			{
				id: "codex",
				name: "Codex",
				executor: "codex",
				found: "found",
				tedix: "added",
				account: "signed-in",
				enabled: true,
				connection: "signed-in",
				version: "1.0.0",
				desktop: true,
				bothInstalled: false,
				readVerified: true,
				hookTrust: "trusted",
				canAdd: true,
				canSignIn: true,
				canSignInAccount: true,
				note: "",
			},
		];
		const anotherRunner = {
			index: 0,
			executor: "codex",
			organization: "org_other",
			enabled: true,
			running: true,
			online: true,
		};
		state.status.runners = [anotherRunner];
		const shell = fakeShell(state);
		let publish!: (state: PanelState) => void;
		shell.onState = (listener) => {
			publish = listener;
		};
		window.tedixShell = shell;
		const container = render("coding-tools");
		await flush();
		await openDisclosure(container, "Connect more apps");
		const button = (label: string) => {
			const found = [...container.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === label,
			);
			expect(found).toBeDefined();
			return found!;
		};
		const ready = () =>
			[...container.querySelectorAll("span")].some(
				(span) => span.textContent?.trim() === "Ready",
			);
		expect(ready()).toBe(false);
		await act(async () => button("Enable tasks on this Mac").click());
		expect(shell.setup).toHaveBeenCalledWith("run-tasks", "codex");

		await act(async () =>
			publish({
				...state,
				setup: {
					...state.setup,
					steps: {
						"run:codex": {
							working: "Waiting for acme to approve the Codex runner…",
							address:
								"https://acme.example/work?tab=needs-you&type=approvals&approval=existing",
							approval: true,
						},
					},
				},
			}),
		);
		expect(container.textContent).toContain(
			"Waiting for acme to approve the Codex runner",
		);
		expect(ready()).toBe(false);
		await act(async () => button("Open approval").click());
		expect(shell.setup).toHaveBeenCalledWith("open-sign-in", "run:codex");

		const target = {
			...anotherRunner,
			index: 1,
			organization: "org_acme",
			online: false,
		};
		await act(async () =>
			publish({
				...state,
				status: { ...state.status, runners: [anotherRunner, target] },
			}),
		);
		expect(container.textContent).toContain(
			"Waiting for acme to see the Codex runner online",
		);
		expect(ready()).toBe(false);

		await act(async () =>
			publish({
				...state,
				status: {
					...state.status,
					runners: [anotherRunner, { ...target, online: true }],
				},
			}),
		);
		expect(ready()).toBe(true);
	});
});
