import { computer } from "./computer";
import { homedir } from "node:os";
import { app } from "electron";
import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import { type CliState, readCli } from "./cli";
import { sharedProfile } from "./cli-profiles";
import {
	desktopAppPath,
	desktopAppVersion,
	type DesktopApp,
	harnessTarget,
	locateDesktopApps,
} from "./harness-target";
import { linkedMacView } from "./machine-link";
import type { RunEventAddress } from "./run-events";
import { loginRecovered, loginRecovery } from "./setup-login-recovery";
import {
	type Reach,
	checkReach,
	reach,
	reachDetail,
	resetReach,
} from "./setup-reach";
import {
	agentStatus,
	readAgentStatus,
	readingStatus,
	readSessionProjects,
	routing,
	type Routing,
	sessionOrganization,
	sessionProjects,
	type SessionProject,
	sessionsChosen,
} from "./setup-routing-status";
import { changed, safe, steps, type StepRun } from "./setup-runtime";
import { step } from "./setup-step";
import {
	activeProfile,
	chatGptStatus,
	organization,
	profiles,
	readSignIn,
	signedIn,
	signInLeftOut,
} from "./setup-sign-ins";
import { projectFolder } from "./setup-tasks";
import { TOOLS } from "./setup-tool-specs";
import {
	appIcons,
	readAppIcons,
	toolFacts,
	type ToolRow,
	toolRows,
} from "./setup-tools";
import { refreshShellPath } from "./shell";
import { T3_DESKTOP_SPEC } from "./t3-target";
import { type Connection, tedixAccountSummary } from "./tool-connection";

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
	/**
	 * Chosen permissions the latest Tedix sign-in on this Mac went on without,
	 * one sentence per organization. Empty when nothing was left out.
	 */
	signInLeftOut: string;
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
	linkedMac?: ReturnType<typeof linkedMacView>;
	tools: ToolRow[];
	t3Name: string;
	/**
	 * Tools whose finished runs Tedix Cloud can follow, by tool id. `address`
	 * is what the tool itself reported; without one, `problem` says what to do.
	 */
	runEvents: Record<string, { event: string } & RunEventAddress>;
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
	chatGpt: ReturnType<typeof chatGptStatus>;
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

let cli: CliState = { kind: "missing", version: "", canRestore: false };
export let appSignIn: AppSignIn = {
	state: "unknown",
	name: "",
	email: "",
	waiting: false,
};

/** The main window tells the checklist who is signed in to Tedix in the app. */
export function setAppSignIn(next: AppSignIn): void {
	if (JSON.stringify(next) === JSON.stringify(appSignIn)) return;
	appSignIn = next;
	changed();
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
				? `  Desktop app: ${short(target.appPath)} ${desktopAppVersion(target.desktopApp)} · its own tool: ${target.bundled ? `${short(target.bundled)} ${usesApp ? usedVersion : ""}`.trim() : "not found"}`
				: "  Desktop app: not found",
			target.standalone
				? `  Command: ${short(target.standalone)} ${usesApp ? (facts?.other?.version ?? "") : usedVersion}`.trimEnd()
				: "  Command: not found",
		);
		if (!row || row.found === "absent") continue;
		lines.push(
			`  Tedix uses: ${target.command ? (usesApp ? "the desktop app's own tool" : "the command") : "nothing yet"}`,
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
		signInLeftOut: [...signInLeftOut].join(" "),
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
		t3Name: T3_DESKTOP_SPEC.name,
		runEvents: Object.fromEntries(
			TOOLS.flatMap(({ id, runEvents }) => {
				const found = toolFacts[id]?.runEvents;
				return runEvents && found
					? [[id, { event: runEvents.event, ...found }]]
					: [];
			}),
		),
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
		chatGpt: chatGptStatus(),
		cowork: coworkState(),
		appIcons,
		looking: readingStatus !== undefined,
	};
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
	if (switched) resetReach();
	changed();
	if (deep || switched || !agentStatus || signedIn !== was)
		void readAgentStatus();
	if (deep || (signedIn && !was) || sessionOrganization !== organization())
		void readSessionProjects(step);
	if (deep || switched || (signedIn && !was)) void checkReach();
}
