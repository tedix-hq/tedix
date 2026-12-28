import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { toast, Toaster } from "@/components/kumo/toast";
import { nextFix } from "@/lib/desktop-panel-fixes";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { absoluteTime } from "@/lib/time";
import { AgentsBody } from "./desktop-agents-body";
import { CopyButton } from "./desktop-settings-panel-parts";
import { SessionsPanel } from "./desktop-sessions-panel";
import { ThisMacBody } from "./desktop-this-mac";
import { ThisMacAccess } from "./desktop-this-mac-access";

// These pages say "computer" on Linux, where the hosted tests run.
vi.hoisted(() =>
	Object.defineProperty(navigator, "userAgent", {
		configurable: true,
		value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
	}),
);

const macState = {
	status: {
		runners: [],
		activeTasks: [],
		activeRuns: 0,
		servingIndex: 0,
		machineName: "Build Mac",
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

const codex = {
	id: "codex",
	executor: "codex",
	found: "found",
	desktop: true,
	tedix: "unknown",
} as PanelState["setup"]["tools"][number];

function bridge(overrides: Partial<DesktopShellApi> = {}): DesktopShellApi {
	return overrides as DesktopShellApi;
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
});

afterEach(() => {
	act(() => {
		toast.dismiss();
		root.unmount();
	});
	host.remove();
	vi.unstubAllGlobals();
});

function render(node: ReactNode) {
	act(() => root.render(node));
}

function buttonNamed(label: string) {
	return Array.from(host.querySelectorAll("button")).find(
		(button) => button.textContent?.trim() === label,
	);
}

test("a bundled local workspace still allows linking after desktop sign-in", () => {
	const state = {
		...macState,
		app: { ...macState.app, localWorkspace: true },
		setup: { ...macState.setup, signedIn: true },
	};
	render(<ThisMacAccess api={bridge()} state={state} />);
	expect(buttonNamed("Link this Mac")).toBeUndefined();

	state.setup.app = { ...state.setup.app, state: "in" };
	render(<ThisMacAccess api={bridge()} state={state} />);
	expect(buttonNamed("Link this Mac")?.disabled).toBe(false);
});

test("This Mac shows what a sign-in left out in the published app, during it and after it failed", () => {
	const signInLeftOut =
		"Example does not offer running tasks in connected apps (connections.execute). Sample does not offer reading from connected apps (connections.read).";
	for (const signIn of [
		{ working: "Finish authorizing this Mac in your browser…" },
		{ done: "This Mac is signed in again." },
		{ error: "This Mac could not confirm the new sign-in. Try again." },
	]) {
		const state = {
			...macState,
			app: { ...macState.app, localWorkspace: true },
			setup: {
				...macState.setup,
				signedIn: true,
				signInLeftOut,
				organizationProfiles: [{ id: "org_example", name: "example" }],
				steps: { "sign-in": signIn },
			},
		};
		render(<ThisMacBody api={bridge()} state={state} />);
		expect(host.textContent).toContain(signInLeftOut);
	}
});

test("This Mac announces runner action failures", () => {
	const lastOutput = "Could not pause runners: Permission denied";
	render(<ThisMacBody api={bridge()} state={{ ...macState, lastOutput }} />);

	expect(host.querySelector('[role="status"]')?.textContent).toBe(lastOutput);
});

test("a linked Mac shows its linked name, last check-in and Computers control", () => {
	const lastSeenAt = "2026-12-25T08:00:00.000Z";
	render(
		<ThisMacAccess
			api={bridge()}
			state={{
				...macState,
				setup: {
					...macState.setup,
					app: { ...macState.setup.app, state: "in" },
					signedIn: true,
					linkedMac: {
						name: "Studio (2)",
						linkedAt: "2026-12-24T08:00:00.000Z",
						lastSeenAt,
					},
				},
			}}
		/>,
	);
	expect(host.textContent).toContain("Linked as Studio (2)");
	expect(host.textContent).toContain(
		`Last check-in: ${absoluteTime(lastSeenAt)}`,
	);
	expect(buttonNamed("Computers")).toBeDefined();
});

test("a Mac with no agent turned on is not reported as broken", () => {
	const app = {
		...macState.app,
		runnerState: "attention" as const,
		problem: "Tedix isn’t receiving work on this Mac.",
	};
	const setup = {
		...macState.setup,
		app: { state: "in" as const },
		signedIn: true,
	};
	const state = { ...macState, app, setup } as PanelState;
	expect(nextFix(state)).toBeUndefined();

	const runners = [
		{ index: 0, executor: "codex", enabled: true, running: false },
	] as PanelState["status"]["runners"];
	const status = { ...state.status, runners };
	expect(nextFix({ ...state, status })?.fix?.label).toBe("Restart");
});

test("unreadable work rules explain the hold without exposing command output", () => {
	const problem =
		"runner rules could not be read (Tedix CLI read failed (exit 2): private details): no work will be admitted until they can be read";
	const state = {
		...macState,
		app: { ...macState.app, runnerState: "attention", problem },
		setup: { ...macState.setup, signedIn: true, app: { state: "in" } },
		status: {
			...macState.status,
			runners: [
				{ index: 0, executor: "codex", enabled: true, running: false, problem },
			],
		},
	} as PanelState;
	const client = new QueryClient({
		defaultOptions: { queries: { enabled: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ThisMacBody api={bridge()} state={state} />
		</QueryClientProvider>,
	);
	expect(host.textContent).toContain("No new tasks can start");
	expect(host.textContent).not.toContain("private details");
	expect(buttonNamed("Try again")?.disabled).toBe(false);
});

test("This Mac keeps the staged restart available after an update recheck fails", () => {
	const failure = "The release feed could not be reached.";
	const state = {
		...macState,
		app: { ...macState.app, updateReady: "2.0.0", updateCheckFailure: failure },
	};
	render(<ThisMacBody api={bridge()} state={state} />);

	expect(buttonNamed("Restart to update")?.disabled).toBe(false);
	expect(host.textContent).toContain(failure);
});

test("This Mac saves the name on blur only when it changes", async () => {
	const set = vi.fn<DesktopShellApi["set"]>().mockResolvedValue(undefined);
	render(<ThisMacBody api={bridge({ set })} state={macState} />);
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
	changeName("New name");
	changeName("Build Mac");
	await act(async () => name.blur());
	expect(set).not.toHaveBeenCalled();

	act(() => name.focus());
	changeName("  Renamed Mac  ");
	await act(async () => name.blur());
	expect(set).toHaveBeenCalledExactlyOnceWith(0, "machineName", "Renamed Mac");
});

test("This Mac keeps file and command access off and explains a rejected change", async () => {
	const reason = "The runner settings file is read-only.";
	const set = vi
		.fn<DesktopShellApi["set"]>()
		.mockRejectedValue(new Error(reason));
	const state = {
		...macState,
		status: { ...macState.status, machineName: "" },
	};
	render(
		<>
			<ThisMacBody api={bridge({ set })} state={state} />
			<Toaster />
		</>,
	);

	await act(async () => buttonNamed("Advanced")!.click());
	const toggle = host.querySelector<HTMLElement>(
		'[role="switch"][aria-label="Let tedis edit files and run commands"]',
	)!;
	await act(async () => toggle.click());

	expect(set).toHaveBeenCalledExactlyOnceWith(0, "machineWriteMode", "allow");
	expect(toggle.getAttribute("aria-checked")).toBe("false");
	expect(
		document.querySelector("[data-os-toast-outlet]")?.textContent,
	).toContain(reason);
});

test("Sessions shows a named loading skeleton and clears a rejected capture change on success", async () => {
	const loading: PanelState["setup"] = {
		...macState.setup,
		signedIn: true,
		tools: [codex],
		steps: { sessions: { working: "Reading projects" } },
		sessionProjects: [],
	};
	const failure = "Session capture is unavailable.";
	const setup = vi
		.fn<DesktopShellApi["setup"]>()
		.mockRejectedValueOnce(new Error(failure))
		.mockResolvedValue(undefined);
	const api = bridge({ setup });
	render(<SessionsPanel api={api} state={{ ...macState, setup: loading }} />);
	expect(
		host.querySelector(
			'[role="status"][aria-label="Reading projects"] [data-slot="skeleton"]',
		),
	).not.toBeNull();

	const loaded = {
		...loading,
		steps: {},
		sessionProjects: [
			{
				id: "p1",
				name: "Project One",
				updatedAt: new Date().toISOString(),
				on: { codex: true },
			},
		],
	};
	render(<SessionsPanel api={api} state={{ ...macState, setup: loaded }} />);
	const toggle = host.querySelector<HTMLElement>('[role="switch"]')!;
	const checkbox = host.querySelector<HTMLElement>('[role="checkbox"]')!;
	await act(async () => toggle.click());
	expect(setup).toHaveBeenLastCalledWith("sessions-off", "*|p1");
	expect(host.querySelector('[role="alert"]')?.textContent).toBe(failure);

	await act(async () => checkbox.click());
	expect(setup).toHaveBeenLastCalledWith("sessions-off", "codex|p1");
	expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("a failed local inventory still allows separate Codex and ChatGPT checks", async () => {
	const state = {
		...macState,
		setup: {
			...macState.setup,
			desktopApps: { chatgpt: true },
			chatGpt: { status: "Tedix authorized", checkedAt: Date.now() },
			tools: [codex],
		},
	} as PanelState;
	const setup = vi.fn<DesktopShellApi["setup"]>().mockResolvedValue(undefined);
	render(<AgentsBody state={state} api={bridge({ setup })} />);

	await act(async () => buttonNamed("Check plugin")!.click());
	await act(async () => buttonNamed("Check again")!.click());
	expect(setup.mock.calls).toEqual([
		["check", "codex"],
		["check", "chatgpt"],
	]);
	expect(host.textContent).not.toContain("Last successful Tedix call");
});

test("Copy shows Copied only after the bridge copy succeeds", async () => {
	const copy = vi
		.fn<DesktopShellApi["copy"]>()
		.mockRejectedValueOnce(new Error("clipboard denied"))
		.mockResolvedValueOnce(undefined);
	render(<CopyButton text="report" api={bridge({ copy })} />);
	const button = buttonNamed("Copy")!;
	await act(async () => button.click());
	expect(button.textContent).toBe("Copy failed");
	await act(async () => button.click());
	expect(button.textContent).toBe("Copied");
});

test("removing one saved site sends only its grant id and keeps other sites visible", async () => {
	const sites = [
		{ id: "one", name: "Iris", origin: "https://first.example" },
		{ id: "two", name: "Iris", origin: "https://second.example" },
	].map((site) => ({ ...site, covers: "actions" as const }));
	const browserPermissions = vi.fn(async (id?: string) =>
		sites.filter((site) => site.id !== id),
	);
	const api = bridge({ browserPermissions });
	await act(async () =>
		root.render(<ThisMacBody state={macState} api={api} />),
	);
	const remove = host.querySelector<HTMLButtonElement>(
		'button[aria-label*="first.example"]',
	);
	expect(remove).toBeTruthy();
	await act(async () => remove!.click());
	expect(browserPermissions).toHaveBeenLastCalledWith("one");
	expect(host.textContent).not.toContain("first.example");
	expect(host.textContent).toContain("second.example");
	expect(host.textContent).toContain("can click, type and read on its site");
});
