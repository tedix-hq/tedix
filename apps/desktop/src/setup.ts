import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { app } from "electron";
import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import { type CliState, manageCli, readCli, restoreCli } from "./cli";
import { sharedProfile } from "./cli-profiles";
import {
	desktopAppPath,
	desktopAppVersion,
	type DesktopApp,
	harnessPath,
	harnessTarget,
	locateDesktopApps,
} from "./harness-target";
import { log } from "./log";
import { readRunners, setRunnerField } from "./runners-file";
import { loginRecovered, loginRecovery } from "./setup-login-recovery";
import {
	agentStatus,
	markSessionsChosen,
	readAgentStatus,
	readingStatus,
	readSessionProjects,
	routing,
	type Routing,
	SESSION_TOOLS,
	sessionOrganization,
	sessionProjects,
	type SessionProject,
	sessionsChosen,
	type VaultRow,
} from "./setup-routing-status";
import {
	cancelled,
	changed,
	must,
	safe,
	saveSettings,
	settings,
	StepFailure,
	type StepRun,
	steps,
	stops,
	tedix,
} from "./setup-runtime";
import {
	activeProfile,
	loginIdentity,
	organization,
	profiles,
	readLocalSignIns,
	readSignIn,
	revokeReplacedSignIns,
	scopeArgs,
	signedIn,
	signInOnMac,
} from "./setup-sign-ins";
import {
	appIcons,
	checkedAccounts,
	checkOpenCode,
	installDesktopPlugin,
	prepareDevinConnection,
	readAppIcons,
	setVerified,
	type Tool,
	toolFacts,
	type ToolRow,
	toolRows,
	TOOLS,
	verificationTarget,
} from "./setup-tools";
import {
	configDir,
	findCommand,
	lastLine,
	refreshShellPath,
	run,
} from "./shell";
import { linkedMacView } from "./machine-link";
import { T3_DESKTOP_SPEC } from "./t3-target";
import {
	checkedTedixAccount,
	type Connection,
	tedixAccountSummary,
} from "./tool-connection";

const home = homedir();

/** Who is signed in to Tedix in the app's own window. */
export interface AppSignIn {
	state: "in" | "out" | "unknown";
	name: string;
	email: string;
	/** A browser sign-in was started and is not finished yet. */
	waiting: boolean;
}

export interface SetupState {
	cli: CliState;
	/** Tedix in the app's window. */
	app: AppSignIn;
	/** The command-line tool on this Mac is signed in. */
	signedIn: boolean;
	loginRecovery?: {
		workspace: string;
		state: "needs-sign-in" | "expiring";
		expiresAt?: string;
	};
	loginRecovered?: { workspace: string; at: number };
	/**
	 * The one live check that the command-line tool reaches Tedix with its
	 * sign-in. `unavailable`: Tedix was slow or busy, which says nothing about
	 * the sign-in.
	 */
	reach: Reach;
	/** What the live check printed when it did not pass, for "Copy details". */
	reachDetail: string;
	organization: string;
	organizationProfiles: { id: string; name: string }[];
	/** This Mac's link to the organization, made with "Link this Mac". */
	linkedMac?: { name: string; linkedAt: string };
	tools: ToolRow[];
	vaults: VaultRow[];
	t3Name: string;
	/** What setup found on this Mac, in plain text, for "Copy setup details". */
	report: string;
	/** Tedix projects; `on` says, per coding tool, whether its sessions show there. */
	sessionProjects: SessionProject[];
	/** True once session reporting was ever chosen on this Mac. */
	sessionsChosen: boolean;
	repo: string;
	steps: Record<string, StepRun>;
	/** True while the command-line tool or the sign-in is still to do. */
	open: boolean;
	desktopApps: Record<DesktopApp, boolean>;
	/**
	 * Tedix in Claude chat and Cowork: the Claude account's connector, as the
	 * last `claude mcp list` reported it. `absent`: the account has no Tedix
	 * connector. `unknown`: no Claude command could check it.
	 */
	cowork: { connection: Connection | "absent" | "checking" };
	/** Each installed app's own icon, as an image URL, read from the app. */
	appIcons: Partial<Record<DesktopApp, string>>;
	/** True while Tedix looks for apps and checks them. */
	looking: boolean;
	/**
	 * Which tool takes which tasks, one plain sentence per rule, and the file
	 * runners read it from. Undefined when the command-line tool cannot say.
	 */
	routing?: Routing;
}

type Reach = "unchecked" | "checking" | "ok" | "signed-out" | "unavailable";

let cli: CliState = { kind: "missing", version: "", canRestore: false };
let appSignIn: AppSignIn = {
	state: "unknown",
	name: "",
	email: "",
	waiting: false,
};

let reach: Reach = "unchecked";
let reachDetail = "";
/** A live check was asked for while a step was running; it runs afterwards. */
let reachWanted = false;

/** The main window tells the checklist who is signed in to Tedix in the app. */
export function setAppSignIn(next: AppSignIn): void {
	if (JSON.stringify(next) === JSON.stringify(appSignIn)) return;
	appSignIn = next;
	changed();
}

const working = () => Object.values(steps).some((ran) => ran.working);

/**
 * Runs one step: shows its latest output line while it works, then either
 * its result or the real reason it failed. Each step is logged.
 */
async function step(
	key: string,
	work: (say: (line: string) => void, lines: string[]) => Promise<string>,
): Promise<void> {
	if (steps[key]?.working) return;
	const lines: string[] = [];
	const say = (line: string) => {
		if (/^https?:\/\//.test(line) && !key.startsWith("add:")) {
			steps[key] = { ...steps[key], address: line };
			return changed();
		}
		lines.push(safe(line));
		steps[key] = { ...steps[key], working: safe(line).slice(0, 200) };
		changed();
	};
	steps[key] = { working: "Starting…" };
	changed();
	log(`setup: ${key} started`);
	try {
		const done = await work(say, lines);
		steps[key] = { done };
		log(`setup: ${key} done (${done})`);
	} catch (error) {
		if (cancelled.delete(key)) {
			delete steps[key];
			delete stops[key];
			log(`setup: ${key} cancelled`);
			return changed();
		}
		const reason = safe(error instanceof Error ? error.message : String(error));
		const detail = error instanceof StepFailure ? safe(error.detail) : reason;
		const { address, approval, organization } = steps[key] ?? {};
		steps[key] = {
			error: reason,
			details: [`Step: ${key}`, ...lines.slice(-40), detail].join("\n"),
			address,
			approval,
			organization,
		};
		if (detail !== reason) log(`setup: ${key} said: ${detail}`);
		log(`setup: ${key} failed (${reason})`);
	}
	delete stops[key];
	changed();
	if (reachWanted && !working()) void checkReach();
}

function projectFolder(): string | undefined {
	const saved = settings();
	const org = organization();
	return org ? saved.organizationRepos?.[org] : saved.repo;
}

function saveProjectFolder(repo: string): void {
	const org = organization();
	if (org)
		saveSettings({
			organizationRepos: { ...settings().organizationRepos, [org]: repo },
		});
	else saveSettings({ repo });
}

/**
 * What setup found on this Mac, for "Copy setup details": every installation
 * of each agent, which one Tedix uses and what each check last said. Holds no
 * keys or sign-in links, and writes the home folder as `~`. The last checked
 * account is included for the person to review before sending the report.
 */
function setupReport(tools: ToolRow[]): string {
	const short = (path: string) =>
		path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
	const clean = (text: string) =>
		safe(text)
			.replace(/\S+@\S+\.\S+/g, "(email)")
			.replaceAll(home, "~");
	const lines = [
		`Tedix ${app.getVersion()} on macOS ${process.getSystemVersion?.() ?? ""} (${process.arch})`,
		`Command-line tool: ${cli.version || "not found"} (${cli.kind}) · signed in: ${signedIn ? "yes" : "no"} · reaches Tedix: ${reach}`,
		`Signed in to Tedix in the app: ${appSignIn.state === "in" ? "yes" : "no"}${organization() ? ` · organization: ${organization()}` : ""}`,
	];
	for (const tool of TOOLS) {
		const row = tools.find((item) => item.id === tool.id);
		const target = harnessTarget(tool.id);
		const facts = toolFacts[tool.id];
		const usesApp = Boolean(target.desktop);
		const usedVersion =
			facts && facts.command === target.command ? facts.version : "";
		lines.push("", `${tool.name}${target.app ? ` (${target.app})` : ""}`);
		lines.push(
			target.appPath
				? `  Mac app: ${short(target.appPath)} ${desktopAppVersion(target.desktopApp)} · its own tool: ${target.bundled ? `${short(target.bundled)} ${usesApp ? usedVersion : ""}`.trim() : "not found"}`
				: "  Mac app: not found",
			target.standalone
				? `  Command: ${short(target.standalone)} ${usesApp ? (facts?.other?.version ?? "") : usedVersion}`.trimEnd()
				: "  Command: not found",
		);
		if (!row || row.found === "absent") continue;
		lines.push(
			`  Tedix uses: ${target.command ? (usesApp ? "the Mac app's own tool" : "the command") : "nothing yet"}`,
			`  Tedix plugin: ${row.tedix}${row.version ? ` ${row.version}` : ""}${row.enabled ? "" : " (switched off)"} · Tedix sign-in: ${row.connection} · ${tool.name} account: ${row.account} · checked in the last day: ${row.readVerified ? "yes" : "no"} · hooks: ${row.hookTrust}`,
			`  ${tedixAccountSummary(row.tedixAccount, appSignIn.state === "in" ? appSignIn.email : "").text}`,
		);
		if (facts?.other?.connection)
			lines.push(
				`  The command's own Tedix sign-in: ${facts.other.connection}`,
			);
		if (row.note) lines.push(`  Says: ${row.note}`);
		if (row.detail) lines.push(`  Its answer: ${row.detail}`);
		for (const kind of ["account", DESKTOP_LINK_TOOL, "verify"]) {
			const ran = steps[`${kind}:${tool.id}`];
			if (ran?.error) lines.push(`  Last ${kind} failed: ${clean(ran.error)}`);
			if (ran?.error && ran.details)
				lines.push(
					...clean(ran.details)
						.trim()
						.split(/\r?\n/)
						.slice(-8)
						.map((line) => `    ${line}`),
				);
		}
	}
	lines.push(
		"",
		`Claude chat and Cowork connector: ${coworkState().connection}`,
	);
	return lines.join("\n");
}

/**
 * What Claude chat and Cowork can call. The connector belongs to the Claude
 * account, so only a `claude` command can report it; the desktop app's own
 * command answers for the account the person uses in Claude.
 */
function coworkState(): SetupState["cowork"] {
	const { command } = harnessTarget("claude");
	if (!command) return { connection: "unknown" };
	const facts = toolFacts.claude;
	if (!facts || facts.command !== command)
		return { connection: readingStatus ? "checking" : "unknown" };
	return { connection: facts.coworkConnector ?? "absent" };
}

export function setupState(): SetupState {
	const tools = toolRows(agentStatus);
	const targetOrganization = organization();
	return {
		cli,
		app: appSignIn,
		signedIn,
		loginRecovery: loginRecovery(),
		loginRecovered,
		reach,
		reachDetail,
		organization: organization(),
		linkedMac: linkedMacView(targetOrganization),
		organizationProfiles: profiles.map((profile) => ({
			id: profile.org,
			name: sharedProfile(profile)
				? profile.org.replace(/^org_/, "")
				: profile.name,
		})),
		tools,
		vaults: agentStatus && "vaults" in agentStatus ? agentStatus.vaults : [],
		t3Name: T3_DESKTOP_SPEC.name,
		report: setupReport(tools),
		sessionProjects,
		sessionsChosen,
		routing,
		repo: projectFolder() ?? "",
		steps: Object.fromEntries(
			Object.entries(steps).filter(
				([, step]) =>
					!step.organization || step.organization === targetOrganization,
			),
		),
		open: appSignIn.state !== "in",
		desktopApps: {
			claude: Boolean(desktopAppPath("claude")),
			chatgpt: Boolean(desktopAppPath("chatgpt")),
			t3: Boolean(desktopAppPath("t3")),
			cursor: Boolean(desktopAppPath("cursor")),
			antigravity: Boolean(desktopAppPath("antigravity")),
			devin: Boolean(desktopAppPath("devin")),
			opencode: Boolean(desktopAppPath("opencode")),
		},
		cowork: coworkState(),
		appIcons,
		looking: readingStatus !== undefined,
	};
}

/**
 * The one live check: the command-line tool reaches Tedix with this sign-in.
 * It asks Tedix to describe itself, which Tedix refuses without a sign-in
 * and answers in about a second. A slow or busy Tedix is tried once more and
 * then reported as "could not check", never as a failed sign-in. It waits
 * while a step is running, because steps restart this Mac's runners.
 */
let checking: Promise<void> | undefined;
function checkReach(): Promise<void> {
	if (!signedIn) {
		reach = "unchecked";
		return Promise.resolve();
	}
	if (working()) {
		reachWanted = true;
		return Promise.resolve();
	}
	checking ??= (async () => {
		const selectors = scopeArgs();
		const profile = activeProfile?.name;
		reachWanted = false;
		reach = "checking";
		changed();
		let output = "";
		for (let attempt = 0; attempt < 2 && reach === "checking"; attempt++) {
			if (attempt) await new Promise((resolve) => setTimeout(resolve, 3000));
			const result = await tedix(
				[...selectors, "mcp", "call", "server/discover"],
				{ timeoutMs: 20_000 },
			);
			output = safe(result.output);
			if (profile !== activeProfile?.name) {
				checking = undefined;
				return checkReach();
			}
			let answered = false;
			try {
				answered =
					result.ok &&
					Array.isArray(
						(JSON.parse(result.output) as { supportedVersions?: unknown })
							.supportedVersions,
					);
			} catch {
				/* Not the answer Tedix gives. */
			}
			if (answered) reach = "ok";
			else if (
				/\b401\b|not (logged|signed) in|tedix login|sign in again|invalid_grant|unauthori[sz]ed/i.test(
					output,
				)
			)
				reach = "signed-out";
		}
		if (reach === "checking") reach = "unavailable";
		reachDetail = reach === "ok" ? "" : output.trim().slice(-2000);
		log(
			`setup: live check ${
				reach === "ok"
					? "passed"
					: reach === "signed-out"
						? "says the command-line tool is not signed in"
						: `could not run (${lastLine(output) || "no answer"})`
			}`,
		);
		checking = undefined;
		changed();
	})();
	return checking;
}

/** Local discovery must not run agents' connection checks or query Tedix Cloud. */
export async function refreshSetup(
	deep: boolean,
	localOnly = false,
): Promise<void> {
	if (deep) await refreshShellPath();
	cli = await readCli();
	if (localOnly) {
		if (deep) {
			await locateDesktopApps();
			await readAppIcons();
		}
		changed();
		return;
	}
	const was = signedIn;
	const previous = activeProfile;
	await readSignIn();
	const switched =
		previous?.name !== activeProfile?.name ||
		previous?.org !== activeProfile?.org;
	if (switched) reach = "unchecked";
	changed();
	if (deep || switched || !agentStatus || signedIn !== was)
		void readAgentStatus();
	if (deep || (signedIn && !was) || sessionOrganization !== organization())
		void readSessionProjects(step);
	if (deep || switched || (signedIn && !was)) void checkReach();
}

const ACTIONS = [
	"check",
	"manage-cli",
	"restore-cli",
	"sign-in",
	"add-organization",
	"select-organization",
	"app-sign-in",
	"cancel",
	DESKTOP_LINK_TOOL,
	"verify",
	"run-tasks",
	"choose-folder",
	"clear-folder",
	"remove",
	"replace-plugin",
	"sessions-on",
	"sessions-off",
	"account-sign-in",
	"vault-sign-in",
	"open-sign-in",
	"link-mac",
] as const;
export type SetupAction = (typeof ACTIONS)[number];

/** A folder that holds a Git checkout: what code tasks work in. */
const isCodeProject = (folder: string) =>
	existsSync(join(folder, ".git")) || existsSync(join(folder, "HEAD"));

/** What the checklist needs from the window: a folder chooser and the app's own sign-in. */
export interface SetupHost {
	chooseFolder: () => Promise<string | undefined>;
	appSignIn: () => Promise<void>;
	/** Links this Mac to the signed-in organization; returns the name it got. */
	linkMac: () => Promise<string>;
	openSignIn: (url: string) => Promise<void>;
	/** Starts this Mac's runners when none run; leaves running ones alone. */
	startRunnersIfStopped: () => Promise<void>;
	/** Asks the person before Tedix is taken out of an agent. */
	confirmRemove: (name: string) => Promise<boolean>;
	/** Which agents run tasks changed outside the task switches. */
	tasksChanged: () => void;
}

/** Carries out one button of the checklist. */
export async function setupAction(
	action: SetupAction,
	id: string,
	{
		chooseFolder,
		appSignIn: signInToApp,
		linkMac,
		openSignIn,
		startRunnersIfStopped,
		confirmRemove,
		tasksChanged,
	}: SetupHost,
): Promise<void> {
	if (!ACTIONS.includes(action)) return;
	const tool = TOOLS.find((item) => item.id === id);
	if (action === "check") return refreshSetup(true);
	if (action === "app-sign-in")
		return step(action, async (say) => {
			say(appSignIn.waiting ? "Opening your browser…" : "Starting sign-in…");
			await signInToApp();
			return "Sign-in started.";
		});
	if (action === "link-mac")
		return step(action, async (say) => {
			say("Linking this Mac…");
			return `Linked as ${await linkMac()}.`;
		});
	if (action === "open-sign-in") {
		const pending = ["account", DESKTOP_LINK_TOOL, "run", "vault"].some(
			(kind) => id.startsWith(`${kind}:`),
		)
			? steps[id]
			: undefined;
		const openable =
			pending &&
			(pending.working || pending.error) &&
			(!pending.organization || pending.organization === organization())
				? pending.address
				: undefined;
		const url = openable ? URL.parse(openable) : undefined;
		if (url && url.protocol === "https:" && !url.username && !url.password)
			return openSignIn(url.href);
		return;
	}
	if (action === "cancel") {
		if (stops[id]) cancelled.add(id);
		return stops[id]?.();
	}
	if (action === "choose-folder") {
		const repo = await chooseFolder();
		if (!repo) return changed();
		if (!isCodeProject(repo))
			steps.folder = {
				error:
					"Code tasks need a project folder that holds code managed with Git, and this folder does not. Choose another folder, or choose Use without a folder: agents then run every task that needs no code.",
			};
		else {
			delete steps.folder;
			saveProjectFolder(repo);
		}
		return changed();
	}
	if (action === "clear-folder") {
		delete steps.folder;
		saveProjectFolder("");
		return changed();
	}
	if (action === "manage-cli" || action === "restore-cli") {
		await step("cli", (say) =>
			action === "manage-cli" ? manageCli(say) : restoreCli(say),
		);
		return refreshSetup(false);
	}
	if (action === "select-organization") {
		if (working() || !profiles.some((profile) => profile.org === id)) return;
		saveSettings({ organization: id });
		for (const key of Object.keys(steps))
			if (key.startsWith("run:")) delete steps[key];
		return refreshSetup(false);
	}
	if (action === "sign-in" || action === "add-organization") {
		if (working()) return;
		const profile = activeProfile;
		const recovery = action === "sign-in" ? loginRecovery() : undefined;
		const target =
			action === "sign-in"
				? recovery
					? { workspace: recovery.workspace }
					: { org: profile?.org ?? settings().organization }
				: undefined;
		await step("sign-in", (say) => signInOnMac("sign-in", say, target));
		if (profile?.org !== organization())
			for (const key of Object.keys(steps))
				if (key.startsWith("run:") && !steps[key]?.working) delete steps[key];
		return refreshSetup(false);
	}
	if (action === "sessions-on" || action === "sessions-off") {
		// `id` is "<tool or *>|<project ids>", and "|<project ids>" to first
		// switch those on for every tool (the default nobody chose yet).
		const [who = "", list = "", first = ""] = id.split("|");
		const defaults = sessionProjects.filter((project) =>
			first.split(",").includes(project.id),
		);
		const org = organization();
		const tools = who === "*" ? SESSION_TOOLS : [who];
		const projects = sessionProjects.filter((project) =>
			list.split(",").includes(project.id),
		);
		if (
			!projects.length ||
			!tools.every((tool) => SESSION_TOOLS.includes(tool)) ||
			!signedIn ||
			org !== sessionOrganization
		)
			return;
		const on = action === "sessions-on";
		const selectors = scopeArgs();
		await step(`sessions:${who}`, async () => {
			if (defaults.length)
				for (const tool of SESSION_TOOLS) {
					await must(
						tedix(
							[
								...selectors,
								"setup",
								"agents",
								"context",
								"session-reporting",
								"--state",
								"on",
								"--project",
								defaults.map((project) => project.id).join(","),
								"--harness",
								tool,
								"--json",
							],
							{ timeoutMs: 30_000 },
						),
					);
					for (const project of defaults) project.on[tool] = true;
				}
			for (const tool of tools)
				await must(
					tedix(
						[
							...selectors,
							"setup",
							"agents",
							"context",
							"session-reporting",
							"--state",
							on ? "on" : "off",
							"--project",
							projects.map((project) => project.id).join(","),
							"--harness",
							tool,
							"--json",
						],
						{ timeoutMs: 30_000 },
					),
				);
			if (org === organization()) {
				markSessionsChosen();
				for (const project of projects)
					for (const tool of tools) project.on[tool] = on;
			}
			return "";
		});
		return;
	}
	if (action === "vault-sign-in" && (id === "pass-cli" || id === "op")) {
		const key = `vault:${id}`;
		if (steps[key]?.working) return;
		await step(key, async (say) => {
			const binary = findCommand(id);
			if (!binary)
				throw new Error(
					`The ${id} command was not found on this Mac. Install it, then try again.`,
				);
			say("Finish signing in to your password manager in your browser…");
			const loginArgs = id === "pass-cli" ? ["login"] : ["signin"];
			const [file, args] =
				process.platform === "darwin"
					? ["/usr/bin/script", ["-q", "/dev/null", binary, ...loginArgs]]
					: [binary, loginArgs];
			await must(
				run(file, args, {
					onLine: (line) => {
						const address = line.match(/https:\/\/\S+/)?.[0];
						if (address) say(address);
					},
					onStart: (stop) => {
						stops[key] = stop;
					},
					timeoutMs: 15 * 60_000,
				}),
			);
			if (signedIn && organization()) {
				say("Syncing team credentials to OpenCode…");
				await tedix(
					[...scopeArgs(), "setup", "agents", "sync-opencode", "--json"],
					{ timeoutMs: 60_000 },
				).catch(() => undefined);
			}
			return "Signed in to your password manager.";
		});
		return refreshSetup(true);
	}
	if (!tool) return;
	const { command, desktop } = harnessTarget(tool.id);
	const toolName = desktop ?? tool.name;
	const probeEnv = command
		? { PATH: [dirname(command), harnessPath()].join(delimiter) }
		: undefined;
	if (action === "replace-plugin" && tool.id === "codex" && command) {
		// The published plugin ships no hooks; the one inside this app has
		// them. Swapping plugins keeps the Tedix sign-in, which belongs to the
		// connection, not the plugin.
		await step(`${DESKTOP_LINK_TOOL}:${tool.id}`, async (say) => {
			say(`Replacing the Tedix plugin in ${toolName}…`);
			const options = { env: probeEnv, timeoutMs: 120_000 };
			await run(command, ["plugin", "remove", "tedix@tedix-plugins"], options);
			await run(
				command,
				["plugin", "marketplace", "remove", "tedix-plugins"],
				options,
			);
			await installDesktopPlugin("codex", command, options);
			return `${toolName} now has the Tedix plugin with hooks. Allow them in ${toolName} under Settings → Hooks.`;
		});
		return refreshSetup(true);
	}
	if (action === "remove") {
		if (!(await confirmRemove(toolName))) return;
		await step(`remove:${tool.id}`, async (say) => {
			say(`Removing Tedix from ${toolName}…`);
			await must(
				tedix(
					[
						...scopeArgs(),
						"setup",
						"agents",
						"--remove",
						`--${tool.id}`,
						"--yes",
					],
					{ env: probeEnv, onLine: say, timeoutMs: 180_000 },
				),
			);
			// It no longer reaches Tedix, so it must not take tasks either.
			readRunners().forEach((runner) => {
				if (runner.executor === tool.executor && runner.enabled)
					setRunnerField(runner.index, "enabled", false);
			});
			tasksChanged();
			setVerified(tool.id);
			return `Tedix is removed from ${toolName}. Choose Connect to add it again.`;
		});
		return refreshSetup(true);
	}
	const verify = () =>
		step(`verify:${tool.id}`, async (say) => {
			setVerified(tool.id);
			if (!command) throw new Error(`Open ${toolName} once, then check again.`);
			const target = verificationTarget(tool.id, command);
			say(`Checking a read inside ${tool.name}…`);
			const output = await must(
				tedix([...scopeArgs(), "setup", "agents", `--${tool.id}`, "--verify"], {
					env: probeEnv,
					onStart: (stop) => {
						stops[`verify:${tool.id}`] = stop;
					},
					timeoutMs: 150_000,
				}),
			);
			setVerified(tool.id, target);
			// Only the host's profile result is evidence; never substitute the app login.
			const account = checkedTedixAccount(output);
			if (account && target)
				checkedAccounts[tool.id] = { ...target, account, at: Date.now() };
			if (tool.id === "devin" || tool.id === "opencode") {
				const facts = toolFacts[tool.id];
				if (facts?.command === command) facts.tedixAccount = account;
			}
			return `A Tedix read succeeded inside ${toolName}${account ? `, as ${account}` : ""}.`;
		});
	// One Connect carries an app through sign-in and verification: it adds
	// Tedix when missing, reuses an authorization that still works instead of
	// asking for consent again, and ends with the host read — no second
	// click and no separate Check connection.
	const connectTool = async (): Promise<boolean> => {
		if (!tool.signIn || !command || toolFacts[tool.id]?.signInWorks === false)
			return false;
		const key = `${DESKTOP_LINK_TOOL}:${tool.id}`;
		if (steps[key]?.working || steps[`verify:${tool.id}`]?.working)
			return false;
		await step(key, async (say) => {
			setVerified(tool.id);
			// A verify that just asked for sign-in must not be skipped by a
			// connection check that still trusts the old authorization.
			const verifyWantsSignIn = /sign in/i.test(
				steps[`verify:${tool.id}`]?.error ?? "",
			);
			delete steps[`verify:${tool.id}`];
			const row = toolRows(agentStatus).find((row) => row.id === tool.id);
			const version = toolFacts[tool.id]?.version;
			const source = `${toolName}${version ? ` ${version}` : ""} (${desktop ? "desktop app" : "standalone"})`;
			say(`Adding Tedix to ${source}…`);
			try {
				if (tool.id === "devin") await prepareDevinConnection(command);
				else if (row?.canAdd && tool.add) {
					const options = {
						env: probeEnv,
						onStart: (stop: () => void) => {
							stops[key] = stop;
						},
						timeoutMs: 120_000,
					};
					if (tool.id === "codex" || tool.id === "claude")
						await installDesktopPlugin(tool.id, command, options);
					else
						await must(
							tedix(
								[...scopeArgs(), "setup", "agents", tool.add, "--yes"],
								options,
							),
						);
				}
			} catch {
				throw new Error(
					`Couldn't add Tedix to ${source}. Open the app and check its plugin settings, then try again.`,
				);
			}
			const host =
				agentStatus && "hosts" in agentStatus
					? agentStatus.hosts[tool.status ?? ""]
					: undefined;
			// Codex needs this setting on before it can talk to Tedix.
			if (tool.id === "codex" && host?.protocolEnabled === false)
				if (
					!(
						await run(command, ["features", "enable", "mcp_2026_07_28"], {
							timeoutMs: 60_000,
						})
					).ok
				)
					throw new Error(
						`Couldn't enable Tedix connections in ${source}. Check for an app update, then try again.`,
					);
			if (tool.id === "opencode") {
				if (signedIn && organization()) {
					say("Syncing team providers and credentials to OpenCode…");
					await tedix(
						[...scopeArgs(), "setup", "agents", "sync-opencode", "--json"],
						{ env: probeEnv, timeoutMs: 60_000 },
					).catch(() => undefined);
				}
				say(`Checking that ${source} can see Tedix…`);
				const state = await checkOpenCode(command, key);
				if (state === "unknown" && row?.tedix === "missing")
					throw new Error(
						`${source} could not confirm that Tedix is ready for sign-in. Open OpenCode, then try again.`,
					);
				if (state === "signed-in")
					return "OpenCode is already signed in to Tedix.";
			}
			// An authorization that still works needs no second consent:
			// verify what is there instead of signing in again.
			if (
				!verifyWantsSignIn &&
				tool.connection &&
				(await tool.connection(command)) === "signed-in"
			)
				return `Tedix is already signed in from ${toolName}.`;
			say("Finish signing in in your browser…");
			// Remember this install's sign-ins so a fresh one can replace them.
			const priorSignIns =
				(await readLocalSignIns(false, tool.id))[tool.id] ?? [];
			// Claude Code refuses to sign in without a terminal. On a Mac,
			// `script` gives it one; the sign-in itself happens in the browser.
			const [file, args] =
				tool.id === "claude" && process.platform === "darwin"
					? ["/usr/bin/script", ["-q", "/dev/null", command, ...tool.signIn!]]
					: [command, tool.signIn!];
			const login = await run(file, args, {
				onLine: (line) => {
					// OpenCode draws a border before the address.
					const address = line.match(/https:\/\/\S+/)?.[0];
					if (address) say(address);
				},
				onStart: (stop) => {
					stops[`${DESKTOP_LINK_TOOL}:${tool.id}`] = stop;
				},
				timeoutMs: 15 * 60_000,
			});
			if (!login.ok)
				throw new Error(
					`Tedix sign-in did not finish in ${source}. Try signing in again.`,
				);
			// Connect replaces this Mac's grant: end the revisions the new
			// token no longer carries and leave every other sign-in alone.
			const kept = new Set(
				((await readLocalSignIns(false, tool.id))[tool.id] ?? []).map(
					(claim) => claim.revision,
				),
			);
			const replaced = priorSignIns.filter(
				(claim) => claim.revision && !kept.has(claim.revision),
			);
			if (replaced.length) await revokeReplacedSignIns(replaced).catch(() => 0);
			return `Signed in to Tedix from ${toolName}.`;
		});
		if (steps[key]?.done) await verify();
		return true;
	};
	if (action === "verify") {
		await verify();
		void readAgentStatus();
		return;
	}
	if (action === DESKTOP_LINK_TOOL && tool.id === "t3") {
		await step(`${DESKTOP_LINK_TOOL}:${tool.id}`, async (say) => {
			await must(
				tedix([...scopeArgs(), "setup", "agents", "--t3", "--yes"], {
					env: probeEnv,
					onLine: say,
					timeoutMs: 120_000,
				}),
			);
			const host =
				agentStatus && "hosts" in agentStatus
					? agentStatus.hosts["t3"]
					: undefined;
			const path = desktopAppPath("t3");
			if (path && host?.serverRunning !== true) {
				say(`Opening ${T3_DESKTOP_SPEC.name}…`);
				await run("/usr/bin/open", ["-a", path]);
				await new Promise((resolve) => setTimeout(resolve, 3_000));
			}
			return `Tedix is added to ${T3_DESKTOP_SPEC.name}.`;
		});
		if (steps[`${DESKTOP_LINK_TOOL}:${tool.id}`]?.done) await verify();
		return refreshSetup(true);
	}
	if (action === DESKTOP_LINK_TOOL && tool.id === "antigravity") {
		await step(`${DESKTOP_LINK_TOOL}:${tool.id}`, async (say) => {
			await must(
				tedix([...scopeArgs(), "setup", "agents", "--antigravity", "--yes"], {
					env: probeEnv,
					onLine: say,
					timeoutMs: 120_000,
				}),
			);
			const path = desktopAppPath("antigravity");
			if (path) await run("/usr/bin/open", ["-a", path]);
			return "Connect Tedix in Antigravity’s MCP settings, then choose Check connection.";
		});
		return refreshSetup(true);
	}
	if (action === DESKTOP_LINK_TOOL) {
		if (await connectTool()) {
			await readingStatus;
			return readAgentStatus();
		}
		return;
	}
	if (action === "account-sign-in" && tool.accountSignIn && command) {
		await step(`account:${tool.id}`, async (say) => {
			// Claude Code wants a terminal for its sign-in; `script` gives it one.
			const [file, args] =
				process.platform === "darwin"
					? [
							"/usr/bin/script",
							["-q", "/dev/null", command, ...tool.accountSignIn!],
						]
					: [command, tool.accountSignIn!];
			await must(
				run(file, args, {
					onLine: say,
					onStart: (stop) => {
						stops[`account:${tool.id}`] = stop;
					},
					timeoutMs: 15 * 60_000,
				}),
			);
			return `Signed in to ${tool.name}.`;
		});
		// The app's own sign-in is the first half of Connect: unless the app
		// is already connected, carry on through install, Tedix sign-in and
		// the verification read without another click.
		if (steps[`account:${tool.id}`]?.done) {
			await readAgentStatus();
			const row = toolRows(agentStatus).find((item) => item.id === tool.id);
			const linked =
				row?.tedix === "added" &&
				row.enabled &&
				row.connection === "signed-in" &&
				row.readVerified;
			if (!linked) await connectTool();
		}
		await readingStatus;
		return readAgentStatus();
	}
	if (action === "run-tasks") return enableTasks(tool, startRunnersIfStopped);
}

function runnerEnrollmentKey(tool: Tool): string | undefined {
	const profile = activeProfile;
	if (signedIn && loginIdentity && profile && !sharedProfile(profile))
		return JSON.stringify([loginIdentity, profile.org, tool.executor]);
}

function setRunnerEnrollmentPending(key: string, pending: boolean): void {
	const keys = new Set(settings().pendingRunnerEnrollments);
	if (keys.has(key) === pending) return;
	if (pending) keys.add(key);
	else keys.delete(key);
	saveSettings({ pendingRunnerEnrollments: [...keys] });
}

/** Reopening Desktop retries the signed-in account's existing approval on this Mac. */
export async function resumeTaskEnrollments(
	startRunnersIfStopped: () => Promise<void>,
): Promise<void> {
	const pending = settings().pendingRunnerEnrollments;
	if (!pending?.length) return;
	for (const tool of TOOLS) {
		const key = runnerEnrollmentKey(tool);
		if (key && pending.includes(key) && harnessTarget(tool.id).command)
			await enableTasks(tool, startRunnersIfStopped, true);
	}
}

async function enableTasks(
	tool: Tool,
	startRunnersIfStopped: () => Promise<void>,
	resuming = false,
): Promise<void> {
	const { command, desktop } = harnessTarget(tool.id);
	const toolName = desktop ?? tool.name;
	const probeEnv = command
		? { PATH: [dirname(command), harnessPath()].join(delimiter) }
		: undefined;
	const runKey = `run:${tool.executor}`;
	if (
		steps["sign-in"]?.working ||
		Object.entries(steps).some(
			([key, ran]) => key.startsWith("run:") && ran.working,
		)
	)
		return;
	await step(runKey, async (say) => {
		if (!command) throw new Error(`Open ${toolName}, then check again.`);
		await readSignIn();
		const previous = activeProfile;
		if ((!signedIn || !previous || sharedProfile(previous)) && !resuming)
			await signInOnMac(runKey, say, {
				org: previous?.org ?? settings().organization,
			});
		const profile = activeProfile;
		const enrollment = runnerEnrollmentKey(tool);
		if (
			resuming &&
			(!enrollment ||
				!settings().pendingRunnerEnrollments?.includes(enrollment))
		)
			return "";
		if (!profile || !enrollment)
			throw new Error(
				"The sign-in names no organization. Sign in again and choose one.",
			);
		const orgLabel = profile.name;
		steps[runKey]!.organization = profile.org;
		const selectors = [
			"--workspace",
			profile.name,
			"--organization",
			profile.org,
		];
		setRunnerEnrollmentPending(enrollment, true);
		const stopWaiting = () => setRunnerEnrollmentPending(enrollment, false);
		const enrollArgs = [
			...selectors,
			"agent",
			"enroll",
			"--agent-harness",
			tool.executor,
		];
		say(`Enrolling the ${tool.name} runner for ${orgLabel} on this Mac…`);
		const approvalDeadline = Date.now() + 15 * 60_000;
		let enrolled = { ok: false, output: "" };
		for (;;) {
			if (cancelled.has(runKey)) throw new Error("Enrollment stopped.");
			if (runnerEnrollmentKey(tool) !== enrollment)
				throw new Error(
					"Return to the original Tedix account and organization to resume enrollment.",
				);
			enrolled = await tedix(enrollArgs, {
				env: probeEnv,
				onStart: (stop) => {
					stops[runKey] = () => {
						stop();
						stopWaiting();
					};
				},
				timeoutMs: 60_000,
			});
			stops[runKey] = stopWaiting;
			if (cancelled.has(runKey)) throw new Error("Enrollment stopped.");
			if (enrolled.ok) break;
			if (!/waiting for owner approval/i.test(enrolled.output)) {
				// A decided request needs an explicit retry. A connection failure
				// can be retried on reopening without losing an existing request.
				if (
					/Owner approval [0-9a-f-]+ for .+ identity is /i.test(enrolled.output)
				) {
					setRunnerEnrollmentPending(enrollment, false);
					delete steps[runKey]!.approval;
					delete steps[runKey]!.address;
				}
				break;
			}
			const approvalUrl = /Decide at (https:\/\/\S+)/i
				.exec(enrolled.output)?.[1]
				?.replace(/\.$/, "");
			steps[runKey]!.approval = true;
			if (approvalUrl) steps[runKey]!.address = approvalUrl;
			say(`Waiting for ${orgLabel} to approve the ${tool.name} runner…`);
			if (Date.now() >= approvalDeadline)
				throw new Error(
					`The ${orgLabel} approval for the ${tool.name} runner is still waiting. Open the approval link, then try again.`,
				);
			await new Promise((resolve) => setTimeout(resolve, 5000));
		}
		if (runnerEnrollmentKey(tool) !== enrollment)
			throw new Error(
				"Return to the original Tedix account and organization to resume enrollment.",
			);
		await must(Promise.resolve(enrolled));
		delete steps[runKey]!.approval;
		delete steps[runKey]!.address;
		delete stops[runKey];
		say(`Starting the ${tool.name} runner for ${orgLabel} on this Mac…`);
		const sameOrg = readRunners().filter(
			(runner) => runner.organization === profile.org,
		);
		const earlier =
			sameOrg.find((runner) => runner.executor === tool.executor) ?? sameOrg[0];
		// A project folder is only for code. Without one the runner starts
		// from an empty folder of its own and gives each task an empty folder.
		const empty = join(configDir(), "no-project");
		const chosen =
			projectFolder() ?? (earlier?.repo === empty ? "" : earlier?.repo);
		const repo = chosen || empty;
		if (chosen) {
			if (!isCodeProject(repo))
				throw new Error(
					"Code tasks need a project folder that holds code managed with Git, and the folder in Settings does not. Under Project folder, choose Use without a folder or another folder, then try again.",
				);
		} else {
			mkdirSync(repo, { recursive: true });
			if (!isCodeProject(repo)) {
				await run("git", ["init", "-q", repo], { timeoutMs: 15_000 });
				await run(
					"git",
					[
						"-C",
						repo,
						"-c",
						"user.name=Tedix",
						"-c",
						"user.email=local@tedix.local",
						"commit",
						"--allow-empty",
						"-q",
						"-m",
						"Initialize workspace",
					],
					{ timeoutMs: 15_000 },
				);
			}
		}
		await must(
			tedix(
				[
					"lane",
					"serve",
					"--executor",
					tool.executor,
					"--coordinated",
					"--install",
					...selectors,
					"--repo",
					repo,
					...(earlier?.rules ? ["--rules", earlier.rules] : []),
				],
				{ env: probeEnv, onLine: say, timeoutMs: 60_000 },
			),
		);
		// A running supervisor reads the new entry by itself and starts only
		// this tool's runner; the other tools keep their tasks.
		await startRunnersIfStopped();
		setRunnerEnrollmentPending(enrollment, false);
		return `Waiting for ${orgLabel} to see the ${tool.name} runner online.`;
	});
}
