import { delimiter, dirname } from "node:path";
import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import { manageCli, restoreCli } from "./cli";
import { desktopAppPath, harnessPath, harnessTarget } from "./harness-target";
import { codexPluginAccounts } from "./plugin-account";
import { readRunners, setRunnerField } from "./runners-file";
import { installDesktopPlugin } from "./setup-desktop-plugin";
import { prepareDevinConnection } from "./setup-devin";
import { SetupListError } from "./setup-list";
import { loginRecovery } from "./setup-login-recovery";
import {
	agentStatus,
	markSessionsChosen,
	readAgentStatus,
	readingStatus,
	SESSION_TOOLS,
	sessionOrganization,
	sessionProjects,
} from "./setup-routing-status";
import {
	cancelled,
	changed,
	must,
	saveSettings,
	settings,
	steps,
	stops,
	tedix,
	working,
} from "./setup-runtime";
import { appSignIn, refreshSetup } from "./setup-state";
import { step } from "./setup-step";
import {
	activeProfile,
	organization,
	profiles,
	readConnectionGrants,
	readLocalSignIns,
	revokeReplacedSignIns,
	scopeArgs,
	signedIn,
	signInOnMac,
} from "./setup-sign-ins";
import { enableTasks, isCodeProject, saveProjectFolder } from "./setup-tasks";
import { TOOLS } from "./setup-tool-specs";
import {
	checkedAccounts,
	checkOpenCode,
	setVerified,
	toolFacts,
	toolRows,
	verificationTarget,
} from "./setup-tools";
import { run } from "./shell";
import { T3_DESKTOP_SPEC } from "./t3-target";
import { checkedTedixAccount } from "./tool-connection";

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
	"open-sign-in",
	"link-mac",
] as const;
export type SetupAction = (typeof ACTIONS)[number];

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
	if (action === "check" && id === "chatgpt")
		return step("check:chatgpt", async (say) => {
			say("Checking ChatGPT sign-in and recent calls…");
			if (!(await readConnectionGrants()))
				throw new Error(
					"Couldn’t refresh ChatGPT. Check your Tedix sign-in and try again.",
				);
			return "Checked ChatGPT";
		});
	if (action === "check" && id === "codex")
		return step("check:codex", async (say) => {
			const { command } = harnessTarget("codex");
			if (!command) throw new Error("Open ChatGPT and sign in to Codex first.");
			say("Reading your Tedix profile through Codex…");
			const [account] = await codexPluginAccounts(command, "preferred");
			if (!account) throw new Error("Choose a Tedix account in Codex.");
			return `Tedix plugin passed the preferred account check · ${new Date().toLocaleString()}`;
		});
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
		const pending = ["account", DESKTOP_LINK_TOOL, "run"].some((kind) =>
			id.startsWith(`${kind}:`),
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
			} catch (error) {
				if (error instanceof SetupListError) throw error;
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
