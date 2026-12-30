/// <reference types="bun-types" />
import { afterAll, expect, mock, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import type { SetupHost } from "./setup-action-types";
import type { RunOptions, RunResult } from "./shell";
import { CONNECT_URL } from "./cli-profiles";

const folder = mkdtempSync(join(tmpdir(), "tedix-task-setup-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const calls: string[][] = [];
const codeResults = new Map<string, unknown>();
const saved = new Map<string, string>();
let current = "";
const gateway = (name: string) => `https://${name}-unified.mcp.tedix.dev/mcp`;
const signedInMessage = (name: string) =>
	`Logged in to workspace "${name}" (${gateway(name)}). Credentials saved.`;
let approve: (result: RunResult) => void;
let started: () => void;
let loginStarted: Promise<void>;
let starts = 0;
let includeSharedWorkspace = false;
let sharedLoginExpiresAt: string | undefined;
let sharedLoginInvalidated = false;
let sharedLoginFenced = false;
const expiredWorkspaces = new Set<string>();
let grantedScopes: string[] | undefined;
const fixtureSignInCode = "a".repeat(90);
let setupListOutput: string | undefined;
let agentHosts: unknown[] | undefined;
let agentStatusOutput: string | undefined;
let tedixMissing = false;
let codexAccountState = "unknown";
let openCodeVersion = "opencode v2.6.7";
const openCodeLists: string[][] = [];
let openCodeServers = 0;
let openCodeLoads = false;
const enrollOutputs: string[] = [];
let failingGitCommand: "init" | "commit" | undefined;
const shell = await import("./shell");
mock.module("./shell", () => ({
	...shell,
	configDir: () => folder,
	findTedix: () => (tedixMissing ? undefined : "/fixture/tedix"),
	run: async (file: string, args: string[], options: RunOptions) => {
		if (file === "/fixture/opencode" && args[0] === "--version")
			return { ok: true, output: openCodeVersion };
		if (
			file === "/fixture/opencode" &&
			args[0] === "mcp" &&
			args[1] === "list"
		) {
			openCodeLists.push(args);
			// OpenCode 2 answers before it has loaded the Tedix plugin.
			const loading = openCodeLoads && openCodeLists.length % 2;
			return {
				ok: true,
				output: loading
					? "No MCP servers configured\n"
					: "✓ tedix  connected (OAuth)",
			};
		}
		if (file === "/fixture/opencode" && args[0] === "serve") {
			options.onLine?.('{"url":"http://127.0.0.1:4100"}');
			openCodeServers++;
			await new Promise((resolve) =>
				options.signal?.addEventListener("abort", resolve),
			);
			openCodeServers--;
			return { ok: false, output: "" };
		}
		if (file === "/fixture/devin" && args[0] === "mcp" && args[1] === "list") {
			return {
				ok: true,
				output:
					setupListOutput ??
					JSON.stringify(devinConfigured ? [{ name: "tedix" }] : []),
			};
		}
		if (
			file === "/fixture/codex" &&
			args.join(" ") === "plugin marketplace list --json" &&
			setupListOutput !== undefined
		) {
			return { ok: true, output: setupListOutput };
		}
		calls.push(args);
		if (file === "git" && failingGitCommand) {
			if (args.includes(failingGitCommand))
				return { ok: false, output: `fatal: ${failingGitCommand} failed` };
			if (args[0] === "init") mkdirSync(join(folder, "no-project", ".git"));
			if (args.includes("rev-parse"))
				return { ok: false, output: "fatal: Needed a single revision" };
		}
		if (args.includes("--status") && args.includes("--json") && agentHosts)
			return { ok: true, output: JSON.stringify({ hosts: agentHosts }) };
		if (args.includes("--status") && agentStatusOutput !== undefined)
			return { ok: true, output: agentStatusOutput };
		const enrollOutput = args.includes("enroll") && enrollOutputs.shift();
		if (enrollOutput) return { ok: false, output: enrollOutput };
		if (args.includes("login")) {
			options.onLine?.("https://example.com/authorize");
			const result = new Promise<RunResult>((resolve) => {
				approve = (approved) => {
					// As the real command does: each line while it runs, then all of it.
					for (const line of approved.output.split("\n"))
						if (line.trim()) options.onLine?.(line.trim());
					resolve(approved);
				};
				options.onStart?.(() => resolve({ ok: false, output: "cancelled" }));
			});
			started();
			return result;
		}
		if (args.includes("auth") && args.includes("status")) {
			const workspace = flag(args, "--workspace") ?? current;
			const workspaces = [
				...[...saved].map(([name, org]) => ({
					name,
					org,
					mcpUrl: gateway(name),
					current: name === current,
				})),
				...(workspace === "connect" ||
				current === "connect" ||
				includeSharedWorkspace
					? [
							{
								name: "connect",
								mcpUrl: CONNECT_URL,
								current: current === "connect",
							},
						]
					: []),
			];
			if (workspace === "connect") {
				return {
					ok: true,
					output: JSON.stringify({
						workspace,
						workspaces,
						wouldUse:
							sharedLoginInvalidated || sharedLoginFenced
								? "none"
								: "stored-login",
						...(sharedLoginFenced
							? {
									signInState: "needs-sign-in",
									signInReason: "renewal-uncertain",
								}
							: { signInState: "signed-in" }),
						storedLogin: {
							loginId: "fixture-owner",
							...(sharedLoginInvalidated ? { refreshInvalidated: true } : {}),
							refreshExpiresAt: sharedLoginExpiresAt,
							accessToken: {
								dct: "org_example",
								selectedOrganizations: ["org_other", "org_example"],
							},
						},
					}),
				};
			}
			const org = saved.get(workspace);
			const expired = expiredWorkspaces.has(workspace);
			return {
				ok: true,
				output: JSON.stringify({
					workspace,
					workspaces,
					wouldUse: org ? "stored-login" : "none",
					storedLogin: org
						? {
								org,
								loginId: "fixture-owner",
								grantedScopes,
								...(expired
									? { refreshExpiresAt: "2000-01-01T00:00:00Z" }
									: {}),
							}
						: null,
				}),
			};
		}
		if (args.includes("app-sign-in"))
			return { ok: true, output: fixtureSignInCode };
		const source = args[args.indexOf("code") + 1];
		if (args.includes("code") && source && codeResults.has(source))
			return { ok: true, output: JSON.stringify(codeResults.get(source)) };
		return { ok: true, output: "installed" };
	},
}));
mock.module("./codex-account", () => ({
	codexAccount: async () => codexAccountState,
	codexConnection: async () => "unknown",
}));
mock.module("electron", () => ({
	app: {
		getAppPath: () => folder,
		getPath: () => folder,
		getVersion: () => "1.0.0",
	},
	nativeImage: {},
}));
mock.module("./cli", () => ({
	manageCli: async () => {},
	restoreCli: async () => {},
	readCli: async () => ({ kind: "own", version: "1.0.0", canRestore: false }),
}));
let devinProbes = 0;
let devinConfigured = false;
mock.module("./devin-connection", () => ({
	checkDevinConnection: async () => {
		devinProbes++;
		return "signed-out" as const;
	},
}));
const harness = await import("./harness-target");
mock.module("./harness-target", () => ({
	...harness,
	harnessTarget: (id: string) =>
		id === "opencode"
			? { command: "/fixture/opencode", desktop: "OpenCode Desktop" }
			: {
					command:
						id === "devin" || id === "codex" ? `/fixture/${id}` : undefined,
				},
	desktopAppPath: () => undefined,
}));
const { appSignInCode, readSignIn, revokeReplacedSignIns } =
	await import("./setup-sign-ins");
const { saveSettings, settings, steps } = await import("./setup-runtime");
const { setupAction } = await import("./setup-actions");
const { refreshSetup, setupState } = await import("./setup-state");
const setupTools = await import("./setup-tools");
const routingStatus = await import("./setup-routing-status");
const { readAgentStatus } = routingStatus;
const { resumeTaskEnrollments } = await import("./setup-tasks");
const { installDesktopPlugin } = await import("./setup-desktop-plugin");
const host: SetupHost = {
	chooseFolder: async () => {
		throw new Error("Non-code tasks must not ask for a project folder");
	},
	appSignIn: async () => {},
	linkMac: async () => "Mac",
	openSignIn: async () => {},
	openOsInBrowser: async () => {},
	startRunnersIfStopped: async () => {
		starts++;
	},
	confirmRemove: async () => false,
	tasksChanged: () => {},
};

function waitForLogin() {
	loginStarted = new Promise((resolve) => {
		started = resolve;
	});
}

function begin(tool = "codex") {
	saved.clear();
	current = "";
	rmSync(join(folder, "settings.json"), { force: true });
	calls.length = 0;
	starts = 0;
	waitForLogin();
	return setupAction("run-tasks", tool, host);
}

function approveSignIn(workspace: string, org: string) {
	saved.set(workspace, org);
	current = workspace;
	approve({ ok: true, output: signedInMessage(workspace) });
}

const flag = (args: string[], name: string) =>
	args.includes(name) ? args[args.indexOf(name) + 1] : undefined;

test.each(["null", '["old"]', "42"])(
	"settings treats %s as empty before reading or saving preferences",
	(contents) => {
		const path = join(folder, "settings.json");
		writeFileSync(path, contents);
		try {
			expect(settings()).toEqual({});
			saveSettings({ appearance: "dark" });
			expect(settings()).toEqual({ appearance: "dark" });
		} finally {
			rmSync(path, { force: true });
		}
	},
);

test("a truncated settings temp file leaves the previous settings readable", () => {
	const path = join(folder, "settings.json");
	const temp = `${path}.tmp`;
	const previous = {
		organization: "org_example",
		repo: join(folder, "project"),
	};
	saveSettings(previous);
	expect(statSync(path).mode & 0o777).toBe(0o600);

	writeFileSync(temp, '{"organization":');
	chmodSync(temp, 0o644);
	expect(settings()).toEqual(previous);

	saveSettings({ appearance: "dark" });
	expect(settings()).toEqual({ ...previous, appearance: "dark" });
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(existsSync(temp)).toBe(false);
});

test("one task-enable action waits for authorization then installs and starts without a folder choice", async () => {
	const enabling = begin();
	await loginStarted;
	expect(starts).toBe(0);
	expect(calls.some((args) => args.includes("--install"))).toBe(false);
	approveSignIn("example", "org_example");
	await enabling;
	const install = calls.find((args) => args.includes("--install"))!;
	expect(flag(install, "--organization")).toBe("org_example");
	const enroll = calls.find((args) => args.includes("enroll"))!;
	expect(flag(enroll, "--organization")).toBe("org_example");
	expect(flag(enroll, "--agent-harness")).toBe("codex");
	expect(calls.indexOf(enroll)).toBeLessThan(calls.indexOf(install));
	expect(flag(install, "--repo")).toBe(join(folder, "no-project"));
	expect(existsSync(join(folder, "no-project"))).toBe(true);
	expect(starts).toBe(1);
	expect(setupState().steps["run:codex"]?.done).toBeTruthy();
});

test("OpenCode Desktop setup explains what to do when monthly credits are used up", async () => {
	const enabling = begin("opencode");
	await loginStarted;
	const refusal = "This month's Tedix credits are used up.";
	enrollOutputs.push(
		`✘ ${refusal} These still run, each as one direct call such as \`async () => billing.get_billing_overview({})\` (tedix.* on Connect): billing.get_billing_overview, billing.list_usage_resets, billing.use_usage_reset, billing.create_top_up_checkout to buy a top-up, billing.set_pay_as_you_go to turn on pay-as-you-go or raise its limit, discover.search, discover.describe and codemode.__runtime. (monthly_credit_limit_reached)`,
	);
	approveSignIn("example", "org_example");
	await enabling;

	const run = setupState().steps["run:opencode"];
	expect(run?.error).toBe(
		`${refusal} An organization owner can add credits in Billing.`,
	);
	expect(run?.details).toContain(refusal);
	expect(starts).toBe(0);
});

test("OpenCode 2 reads wait for the Tedix plugin on one private server that then ends", async () => {
	const configHome = process.env.XDG_CONFIG_HOME;
	process.env.XDG_CONFIG_HOME = join(folder, "opencode-config");
	const settings = join(folder, "opencode-config", "opencode");
	mkdirSync(settings, { recursive: true });
	writeFileSync(
		join(settings, "opencode.json"),
		JSON.stringify({ plugin: ["/fixture/tedix/.opencode-plugin"] }),
	);
	try {
		for (const [version, args, reads] of [
			[
				"opencode v2.6.7",
				["mcp", "list", "--server", "http://127.0.0.1:4100"],
				4,
			],
			["1.18.29", ["mcp", "list"], 2],
		] as const) {
			openCodeVersion = version;
			openCodeLoads = reads === 4;
			openCodeLists.length = 0;
			await setupTools.readToolFacts();
			expect(setupTools.toolFacts.opencode?.connection).toBe("signed-in");
			expect(await setupTools.checkOpenCode("/fixture/opencode", "test")).toBe(
				"signed-in",
			);
			expect(openCodeLists).toEqual(Array(reads).fill([...args]));
			await Bun.sleep(0);
			expect(openCodeServers).toBe(0);
		}
		// Without the plugin there is nothing to wait for: one read.
		rmSync(settings, { recursive: true });
		openCodeVersion = "opencode v2.6.7";
		openCodeLoads = true;
		openCodeLists.length = 0;
		await setupTools.readToolFacts();
		expect(setupTools.toolFacts.opencode?.connection).toBe("unknown");
		expect(openCodeLists.length).toBe(1);
	} finally {
		if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = configHome;
		openCodeLoads = false;
		openCodeVersion = "opencode v2.6.7";
	}
});

test("a signed-out agent signs in first, and a waiting approval opens by itself once", async () => {
	agentHosts = [{ host: "codex" }];
	codexAccountState = "signed-out";
	const approval = "https://example.com/approvals/1";
	enrollOutputs.push(
		`Enrollment is waiting for owner approval. Decide at ${approval}.`,
		`Enrollment is waiting for owner approval. Decide at ${approval}.`,
	);
	const wait = globalThis.setTimeout;
	const opened: string[] = [];
	try {
		await readAgentStatus();
		calls.length = 0;
		starts = 0;
		saved.clear();
		current = "";
		rmSync(join(folder, "settings.json"), { force: true });
		waitForLogin();
		const enabling = setupAction("run-tasks", "codex", {
			...host,
			openSignIn: async (url) => {
				opened.push(url);
			},
		});
		await loginStarted;
		expect(opened).toEqual([]);
		codexAccountState = "signed-in";
		waitForLogin();
		approve({ ok: true, output: "Signed in" });
		await loginStarted;
		// The approval is asked for again every few seconds.
		globalThis.setTimeout = ((work: () => void) => wait(work, 0)) as never;
		approveSignIn("example", "org_example");
		await enabling;
		expect(opened).toEqual([approval]);
		expect(starts).toBe(1);
	} finally {
		globalThis.setTimeout = wait;
		agentHosts = undefined;
		codexAccountState = "unknown";
		enrollOutputs.length = 0;
	}
});

test.each(["init", "commit"] as const)(
	"a failed git %s stops runner setup and shows Git's output",
	async (command) => {
		const repo = join(folder, "no-project");
		rmSync(repo, { recursive: true, force: true });
		failingGitCommand = command;
		try {
			const enabling = begin();
			await loginStarted;
			approveSignIn("example", "org_example");
			await enabling;

			expect(steps["run:codex"]?.details).toContain(`fatal: ${command} failed`);
			expect(calls.some((args) => args.includes("--install"))).toBe(false);
			expect(starts).toBe(0);
			if (command === "init") {
				expect(calls.some((args) => args.includes("--allow-empty"))).toBe(
					false,
				);
			} else {
				calls.length = 0;
				await setupAction("run-tasks", "codex", host);
				expect(steps["run:codex"]?.details).toContain("fatal: commit failed");
				expect(calls.some((args) => args.includes("--install"))).toBe(false);
				expect(starts).toBe(0);
			}
		} finally {
			failingGitCommand = undefined;
			rmSync(repo, { recursive: true, force: true });
		}
	},
);

test("adding another organization enrolls the same tool under its own profile and rules", async () => {
	writeFileSync(
		join(folder, "settings.json"),
		JSON.stringify({ organization: "org_example" }),
	);
	writeFileSync(
		join(folder, "supervisor-runners.json"),
		JSON.stringify({
			runners: [
				{
					executor: "codex",
					organization: "org_example",
					workspace: "example",
					rules: "example-rules",
				},
				{
					executor: "claude-code",
					organization: "org_sample",
					workspace: "sample",
					rules: "sample-rules",
				},
			],
		}),
	);
	saved.clear();
	saved.set("example", "org_example");
	current = "example";
	calls.length = 0;
	waitForLogin();
	const adding = setupAction("add-organization", "", host);
	await loginStarted;
	approveSignIn("sample", "org_sample");
	await adding;
	expect(
		setupState().organizationProfiles.map((profile) => profile.id),
	).toEqual(["org_example", "org_sample"]);
	await setupAction("run-tasks", "codex", host);
	await setupAction("select-organization", "org_example", host);
	await setupAction("run-tasks", "codex", host);
	const profile = (args: string[]) =>
		["--workspace", "--organization", "--rules"].map((name) =>
			flag(args, name),
		);
	expect(calls.filter((args) => args.includes("enroll")).map(profile)).toEqual([
		["sample", "org_sample", undefined],
		["example", "org_example", undefined],
	]);
	const installs = calls.filter((args) => args.includes("--install"));
	expect(installs.map(profile)).toEqual([
		["sample", "org_sample", "sample-rules"],
		["example", "org_example", "example-rules"],
	]);
	expect(installs.every((args) => args.includes("--coordinated"))).toBe(true);
});

test("a sign-in approved without Run tasks says so, and trying again signs in again", async () => {
	grantedScopes = ["offline_access"];
	try {
		const first = begin();
		await loginStarted;
		approveSignIn("example", "org_example");
		await first;
		expect(steps["run:codex"]?.error).toContain("can't do tasks yet");
		expect(calls.some((args) => args.includes("enroll"))).toBe(false);

		waitForLogin();
		const second = setupAction("run-tasks", "codex", host);
		await loginStarted;
		grantedScopes = ["mcp:work.write"];
		approveSignIn("example", "org_example");
		await second;
		expect(calls.some((args) => args.includes("enroll"))).toBe(true);
		expect(starts).toBe(1);
	} finally {
		grantedScopes = undefined;
	}
});

const leftOutBy = (name: string) =>
	`${name} does not offer reading from connected apps (connections.read), running tasks in connected apps (connections.execute).`;

test("turning on an agent keeps what the sign-in left out, also when the step then fails", async () => {
	const output = `${leftOutBy("Example")} The sign-in continues without them.\n${signedInMessage("example")}`;
	for (const enrolled of [true, false]) {
		const enabling = begin();
		await loginStarted;
		if (!enrolled) enrollOutputs.push("Enrollment failed.");
		saved.set("example", "org_example");
		current = "example";
		approve({ ok: true, output });
		await enabling;
		expect(Boolean(setupState().steps["run:codex"]?.done)).toBe(enrolled);
		expect(setupState().signInLeftOut).toBe(leftOutBy("Example"));
	}
});

test("a sign-in to several organizations names each one that left something out", async () => {
	for (const [first, without] of [
		["Example", ["Sample"]],
		["Example", ["Example", "Sample"]],
		// One name ends with the other, so one notice contains the other.
		["Team Sample", ["Team Sample", "Sample"]],
		["Example", []],
	] as [string, string[]][]) {
		saved.clear();
		waitForLogin();
		const adding = setupAction("add-organization", "", host);
		await loginStarted;
		saved.set("example", "org_example");
		saved.set("sample", "org_sample");
		current = "sample";
		approve({
			ok: true,
			output: [first, "Sample"]
				.flatMap((name) => [
					`Resolving the gateway for organization "${name.toLowerCase()}"…`,
					...(without.includes(name)
						? [`${leftOutBy(name)} The sign-in continues without them.`]
						: []),
					signedInMessage(name.toLowerCase()),
				])
				.join("\n"),
		});
		await adding;
		expect(setupState().signInLeftOut).toBe(without.map(leftOutBy).join(" "));
	}
});

test("a sign-in that fails after the browser still says what it left out", async () => {
	waitForLogin();
	const signing = setupAction("sign-in", "", host);
	await loginStarted;
	approve({
		ok: false,
		output: `${leftOutBy("Example")} The sign-in continues without them.\nCredentials were not saved.`,
	});
	await signing;
	expect(setupState().steps["sign-in"]?.error).toBeTruthy();
	expect(setupState().signInLeftOut).toBe(leftOutBy("Example"));
});

test("denied, unconfirmed and cancelled authorization never installs or starts a runner", async () => {
	for (const result of [
		{ ok: false, output: "Authorization denied" },
		{ ok: true, output: "Done without a stored authorization" },
		null,
	]) {
		const enabling = begin();
		await loginStarted;
		if (result) approve(result);
		else await setupAction("cancel", "run:codex", host);
		await enabling;
		expect(calls.some((args) => args.includes("--install"))).toBe(false);
		expect(starts).toBe(0);
		expect(setupState().steps["run:codex"]?.done).toBeUndefined();
	}
});

test("reopening resumes only the signed-in organization's saved enrollment", async () => {
	saved.set("example", "org_example");
	saved.set("another", "org_another");
	current = "another";
	calls.length = 0;
	starts = 0;
	const existingIntent = JSON.stringify([
		"fixture-owner",
		"org_example",
		"codex",
	]);
	saveSettings({
		organization: "org_another",
		pendingRunnerEnrollments: [existingIntent],
	});
	await refreshSetup(false);
	await resumeTaskEnrollments(host.startRunnersIfStopped);
	expect(calls.some((args) => args.includes("enroll"))).toBe(false);

	saveSettings({ organization: "org_example" });
	await refreshSetup(false);
	expect(setupState().organization).toBe("org_example");
	expect(setupState().signedIn).toBe(true);
	await Promise.all([
		resumeTaskEnrollments(host.startRunnersIfStopped),
		resumeTaskEnrollments(host.startRunnersIfStopped),
	]);
	const enrollments = calls.filter((args) => args.includes("enroll"));
	expect(enrollments).toEqual([
		[
			"--workspace",
			"example",
			"--organization",
			"org_example",
			"agent",
			"enroll",
			"--agent-harness",
			"codex",
		],
	]);
	expect(starts).toBe(1);
	expect(settings().pendingRunnerEnrollments).toEqual([]);
});

test.each(["{}", '{"marketplaces":[null]}'])(
	"Codex plugin setup reports malformed list output (%s)",
	async (output) => {
		setupListOutput = output;
		try {
			await expect(
				installDesktopPlugin("codex", "/fixture/codex", { timeoutMs: 1000 }),
			).rejects.toThrow(
				"Could not read Codex's plugin list. Update Codex and try again.",
			);
		} finally {
			setupListOutput = undefined;
		}
	},
);

test("a failed agent check says whether the result, the tool or the list is at fault", async () => {
	const problem = async (output: string) => {
		agentStatusOutput = output;
		await readAgentStatus();
		const status = routingStatus.agentStatus;
		return status && "problem" in status ? status.problem : undefined;
	};
	try {
		const unreadable = await problem("not JSON");
		expect(unreadable).toContain("could not read");
		expect(await problem("{}")).toBe(unreadable!);
		expect(await problem('{"hosts":[]}')).toContain("listed no apps");
		tedixMissing = true;
		expect(await problem('{"hosts":[]}')).toContain("is not installed");
	} finally {
		agentStatusOutput = undefined;
		tedixMissing = false;
	}
});

test("Devin Connect shows the malformed list message", async () => {
	const key = `${DESKTOP_LINK_TOOL}:devin`;
	setupListOutput = "not JSON";
	try {
		await setupAction(DESKTOP_LINK_TOOL, "devin", host);
		expect(steps[key]?.error).toBe(
			"Could not read Devin's plugin list. Update Devin and try again.",
		);
	} finally {
		setupListOutput = undefined;
		delete steps[key];
	}
});

test("passive setup refreshes and unconfigured Devin skip ACP connection probes", async () => {
	const statusCalls = () =>
		calls.filter(
			(args) =>
				args[0] === "setup" &&
				args[1] === "agents" &&
				args.includes("--status"),
		).length;
	saved.set("example", "org_example");
	current = "example";
	saveSettings({ organization: "org_example" });
	devinConfigured = false;
	devinProbes = 0;
	await refreshSetup(true);
	await Bun.sleep(20);
	expect(devinProbes).toBe(0);

	devinConfigured = true;
	await refreshSetup(true);
	await Bun.sleep(20);
	expect(devinProbes).toBe(1);

	const statusCallsBefore = statusCalls();
	await refreshSetup(false);
	await refreshSetup(false);
	await Bun.sleep(20);
	expect(devinProbes).toBe(1);
	expect(statusCalls()).toBe(statusCallsBefore);
});

test("one shared Connect login routes Desktop calls to the selected organization", async () => {
	saved.clear();
	expiredWorkspaces.clear();
	sharedLoginExpiresAt = undefined;
	sharedLoginInvalidated = false;
	includeSharedWorkspace = true;
	// Even when a stale per-tenant workspace is current on disk, Desktop still
	// discovers the valid shared Connect profile (whose workspace record has no
	// org field) and falls back from the expired per-tenant profile.
	saved.set("example", "org_example");
	expiredWorkspaces.add("example");
	current = "example";
	saveSettings({ organization: undefined, host: undefined });
	calls.length = 0;
	await refreshSetup(false);
	expect(setupState().signedIn).toBe(true);
	expect(setupState().organization).toBe("org_example");
	expect(setupState().organizationProfiles.map(({ id }) => id)).toEqual([
		"org_example",
		"org_other",
	]);

	await setupAction("select-organization", "org_other", host);
	await Bun.sleep(20);
	expect(setupState().signedIn).toBe(true);
	expect(setupState().organization).toBe("org_other");
	expect(
		calls.some(
			(args) =>
				flag(args, "--workspace") === "connect" &&
				flag(args, "--organization") === "org_other" &&
				args.includes("lane") &&
				args.includes("routing"),
		),
	).toBe(true);

	saveSettings({ organization: "org_ungranted" });
	await refreshSetup(false);
	expect(setupState().signedIn).toBe(false);
	await expect(
		appSignInCode("https://ungranted.os.tedix.dev", "fixture-key"),
	).rejects.toThrow("not signed in");

	const origin = "https://other.os.tedix.dev";
	expect(await appSignInCode(origin, "fixture-key")).toBe(fixtureSignInCode);

	saved.clear();
	expiredWorkspaces.clear();
	current = "connect";
	saveSettings({ organization: undefined });
	sharedLoginExpiresAt = "2000-01-01T00:00:00Z";
	await refreshSetup(false);
	expect(setupState().signedIn).toBe(false);
	expect(setupState().organizationProfiles).toEqual([]);
	await expect(appSignInCode(origin, "fixture-key")).rejects.toThrow(
		"not signed in",
	);

	sharedLoginExpiresAt = undefined;
	sharedLoginInvalidated = true;
	await refreshSetup(false);
	expect(setupState().signedIn).toBe(false);
	expect(setupState().organizationProfiles).toEqual([]);
	expect(calls.some((args) => args.includes("login"))).toBe(false);
});

test("reconnects the fenced Connect profile used by a runner without restarting it", async () => {
	saved.clear();
	current = "connect";
	includeSharedWorkspace = true;
	sharedLoginInvalidated = false;
	sharedLoginFenced = true;
	saveSettings({ organization: "org_example" });
	writeFileSync(
		join(folder, "supervisor-runners.json"),
		JSON.stringify({
			runners: [
				{
					executor: "codex",
					organization: "org_example",
					workspace: "connect",
				},
			],
		}),
	);
	await refreshSetup(false);
	expect(setupState().signedIn).toBe(false);
	expect(setupState().loginRecovery).toMatchObject({
		workspace: "connect",
		state: "needs-sign-in",
	});
	const startsBefore = starts;
	waitForLogin();
	const reconnect = setupAction("sign-in", "", host);
	await loginStarted;
	expect(calls).toContainEqual(["login", "--workspace", "connect"]);
	sharedLoginFenced = false;
	approve({ ok: true, output: signedInMessage("connect") });
	await reconnect;
	expect(setupState().signedIn).toBe(true);
	expect(setupState().loginRecovery).toBeUndefined();
	expect(setupState().loginRecovered?.workspace).toBe("connect");
	expect(starts).toBe(startsBefore);
});

test("revokes a replaced sign-in found on the second page", async () => {
	sharedLoginExpiresAt = undefined;
	sharedLoginInvalidated = false;
	sharedLoginFenced = false;
	await readSignIn("connect");

	const claim = { clientId: "client", revision: "old", consentId: "consent" };
	const signIn = {
		mcpServerId: "server",
		serverSlug: null,
		clientId: claim.clientId,
		appId: "app",
		revision: claim.revision,
		clientName: null,
		device: null,
		selectedTenantIds: ["org_example"],
		approvedScopes: [],
		createdAt: "2026-12-01T00:00:00Z",
		lastUsedAt: null,
	};
	for (const [query, endpoint] of [
		["list_mcp_sign_ins", "listMcpSignIns"],
		["revoke_mcp_sign_in", "revokeMcpSignIn"],
	]) {
		codeResults.set(
			`async () => await discover.search({query: "${query}", limit: 5, includeMetadata: true})`,
			{
				results: [
					{
						authorized: true,
						callable: `organizations.${endpoint}`,
						schemaFreshness: { sourceRef: `organizations/${endpoint}` },
					},
				],
			},
		);
	}
	const firstPage =
		'async () => await organizations.listMcpSignIns({"limit":100,"offset":0})';
	const secondPage =
		'async () => await organizations.listMcpSignIns({"limit":100,"offset":100})';
	const revoke =
		'async () => await organizations.revokeMcpSignIn({"mcpServerId":"server","clientId":"client","revision":"old"})';
	codeResults.set(firstPage, {
		items: Array.from({ length: 100 }, (_, index) => ({
			...signIn,
			revision: `other-${index}`,
		})),
		hasMore: true,
		capWarning: false,
	});
	codeResults.set(secondPage, {
		items: [signIn],
		hasMore: false,
		capWarning: false,
	});
	codeResults.set(revoke, { revoked: true });

	const before = calls.length;
	try {
		expect(await revokeReplacedSignIns([claim])).toBe(1);
		expect(
			calls
				.slice(before)
				.filter((args) => args.includes("code"))
				.map((args) => args[args.indexOf("code") + 1])
				.filter((source) => source?.includes("organizations.")),
		).toEqual([firstPage, secondPage, revoke]);
	} finally {
		codeResults.clear();
	}
});
