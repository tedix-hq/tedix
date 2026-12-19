import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vite-plus/test";
import { toast, Toaster } from "@/components/kumo/toast";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { AgentsBody } from "./desktop-agents-body";
import { CopyButton } from "./desktop-settings-panel-parts";
import { SessionsPanel } from "./desktop-sessions-panel";
import { ThisMacBody } from "./desktop-this-mac";

test("This Mac shows the runner action output in the Tasks section", () => {
	const state = {
		lastOutput: "Could not pause runners: Permission denied",
		status: { runners: [], activeTasks: [], activeRuns: 0 },
		setup: {
			cli: { kind: "included", version: "1.0.0" },
			app: { state: "out" },
			steps: {},
			repo: "",
		},
		app: { version: "1.0.0", update: { kind: "idle", text: "" } },
	} as unknown as PanelState;

	const html = renderToStaticMarkup(
		<ThisMacBody api={{} as DesktopShellApi} state={state} />,
	);
	expect(html).toContain(`role="status">${state.lastOutput}</p>`);
});

test("This Mac displays a failed recheck alongside the staged update action", () => {
	const state = {
		status: { runners: [], activeTasks: [], activeRuns: 0 },
		setup: {
			cli: { kind: "included", version: "1.0.0" },
			app: { state: "out" },
			steps: {},
			repo: "",
		},
		app: {
			version: "1.0.0",
			updateReady: "2.0.0",
			update: { kind: "ready", text: "Update ready" },
			updateCheckFailure: "The release feed could not be reached.",
		},
	} as unknown as PanelState;

	const html = renderToStaticMarkup(
		<ThisMacBody api={{} as DesktopShellApi} state={state} />,
	);
	expect(html).toContain("Update ready · 2.0.0");
	expect(html).toContain("Restart to update");
	expect(html).toContain("Last update check failed");
	expect(html).toContain("The release feed could not be reached.");
});

test("This Mac saves the name on blur only when it changes", async () => {
	const state = {
		status: {
			runners: [],
			activeTasks: [],
			activeRuns: 0,
			servingIndex: 0,
			machineName: "Build Mac",
		},
		setup: {
			cli: { kind: "included", version: "1.0.0" },
			app: { state: "out" },
			steps: {},
			repo: "",
		},
		app: { version: "1.0.0", update: { kind: "idle", text: "" } },
	} as unknown as PanelState;
	const set = vi.fn<DesktopShellApi["set"]>().mockResolvedValue(undefined);
	const api = { set } as unknown as DesktopShellApi;
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		act(() => root.render(<ThisMacBody api={api} state={state} />));
		const name = host.querySelector<HTMLInputElement>(
			'input[aria-label="Mac name"]',
		)!;
		const changeName = (value: string) =>
			act(() => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(name, value);
				name.dispatchEvent(new Event("input", { bubbles: true }));
			});

		act(() => name.focus());
		await act(async () => name.blur());
		expect(set).not.toHaveBeenCalled();

		act(() => name.focus());
		changeName("New name");
		changeName("Build Mac");
		await act(async () => name.blur());
		expect(set).not.toHaveBeenCalled();

		act(() => name.focus());
		changeName("  Renamed Mac  ");
		await act(async () => name.blur());
		expect(set.mock.calls).toEqual([[0, "machineName", "Renamed Mac"]]);
	} finally {
		act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

test("This Mac shows the reason a file and command permission change was rejected", async () => {
	const state = {
		status: {
			runners: [],
			activeTasks: [],
			activeRuns: 0,
			servingIndex: 0,
			machineName: "",
			machineWrite: false,
		},
		setup: {
			cli: { kind: "included", version: "1.0.0" },
			app: { state: "out" },
			steps: {},
			repo: "",
			tools: [],
		},
		app: { version: "1.0.0", update: { kind: "idle", text: "" } },
	} as unknown as PanelState;
	const reason = "The runner settings file is read-only.";
	const set = vi
		.fn<DesktopShellApi["set"]>()
		.mockRejectedValue(new Error(reason));
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		act(() =>
			root.render(
				<>
					<ThisMacBody
						api={{ set } as unknown as DesktopShellApi}
						state={state}
					/>
					<Toaster />
				</>,
			),
		);
		const advanced = Array.from(host.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Advanced",
		)!;
		await act(async () => advanced.click());
		const toggle = host.querySelector<HTMLElement>(
			'[role="switch"][aria-label="Let tedis edit files and run commands"]',
		)!;
		await act(async () => toggle.click());

		expect(set).toHaveBeenCalledExactlyOnceWith(0, "machineWriteMode", "allow");
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect(
			document.querySelector(
				"[data-os-toast-outlet] [data-kumo-part='content']",
			)?.textContent,
		).toBe(`Could not change file and command permissions${reason}`);
	} finally {
		act(() => {
			toast.dismiss();
			root.unmount();
		});
		host.remove();
		vi.unstubAllGlobals();
	}
});

test("Sessions shows a skeleton while loading and reports rejected capture changes", async () => {
	const state = {
		setup: {
			signedIn: true,
			tools: [{ executor: "codex", found: "installed" }],
			steps: { sessions: { working: true } },
			sessionProjects: [],
		},
	} as unknown as PanelState;
	const setup = vi.fn<DesktopShellApi["setup"]>();
	const api = { setup } as unknown as DesktopShellApi;
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		act(() => root.render(<SessionsPanel api={api} state={state} />));
		expect(
			host.querySelector('[role="status"] [data-slot="skeleton"]'),
		).not.toBeNull();
		expect(host.textContent).not.toContain("Reading projects");

		state.setup.steps = {};
		state.setup.sessionProjects = [
			{
				id: "p1",
				name: "Project One",
				updatedAt: new Date().toISOString(),
				on: { codex: true },
			},
		];
		act(() => root.render(<SessionsPanel api={api} state={state} />));
		const toggle = host.querySelector<HTMLElement>('[role="switch"]')!;
		const checkbox = host.querySelector<HTMLElement>('[role="checkbox"]')!;
		const alert = () => host.querySelector('[role="alert"]');

		setup.mockRejectedValue(new Error("Session capture is unavailable."));
		await act(async () => toggle.click());
		expect(setup).toHaveBeenLastCalledWith("sessions-off", "*|p1");
		expect(alert()?.textContent).toBe("Session capture is unavailable.");

		setup.mockRejectedValue(undefined);
		await act(async () => checkbox.click());
		expect(setup).toHaveBeenLastCalledWith("sessions-off", "codex|p1");
		expect(alert()?.textContent).toBe("Could not update session capture.");

		setup.mockResolvedValue(undefined);
		await act(async () => toggle.click());
		expect(setup).toHaveBeenLastCalledWith("sessions-off", "*|p1");
		expect(alert()).toBeNull();
	} finally {
		act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

test("a failed local inventory still allows separate Codex and ChatGPT checks", () => {
	const state = {
		status: { runners: [] },
		setup: {
			app: { state: "out" },
			steps: {},
			desktopApps: { chatgpt: true },
			chatGpt: { status: "Tedix authorized", checkedAt: Date.now() },
			tools: [
				{
					id: "codex",
					executor: "codex",
					found: "found",
					desktop: true,
					tedix: "unknown",
				},
			],
		},
	} as unknown as PanelState;
	const setup = vi.fn<DesktopShellApi["setup"]>().mockResolvedValue(undefined);
	const host = document.createElement("div");
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		act(() =>
			root.render(
				<AgentsBody
					state={state}
					api={{ setup } as unknown as DesktopShellApi}
				/>,
			),
		);
		const buttons = Array.from(host.querySelectorAll("button"));
		for (const label of ["Check plugin", "Check again"])
			buttons.find((b) => b.textContent === label)?.click();
		expect(setup.mock.calls).toEqual([
			["check", "codex"],
			["check", "chatgpt"],
		]);
		expect(host.textContent).not.toContain("Last successful Tedix call");
	} finally {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

test("Copy shows Copied only after the bridge copy succeeds", async () => {
	const copy = vi
		.fn<DesktopShellApi["copy"]>()
		.mockRejectedValueOnce(new Error("clipboard denied"))
		.mockResolvedValueOnce(undefined);
	const host = document.createElement("div");
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		act(() =>
			root.render(
				<CopyButton
					text="report"
					api={{ copy } as unknown as DesktopShellApi}
				/>,
			),
		);
		const button = host.querySelector("button")!;
		await act(async () => button.click());
		expect(button.textContent).toBe("Copy failed");
		await act(async () => button.click());
		expect(button.textContent).toBe("Copied");
	} finally {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});
