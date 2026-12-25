import { delimiter, dirname } from "node:path";
import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import { desktopAppPath, harnessPath, harnessTarget } from "./harness-target";
import { followRunsPath, readRunEventAddress } from "./run-events";
import { readRunners, setRunnerField } from "./runners-file";
import type { SetupAction, SetupHost } from "./setup-action-types";
import { installDesktopPlugin } from "./setup-desktop-plugin";
import {
	agentStatus,
	readAgentStatus,
	readingStatus,
} from "./setup-routing-status";
import { must, steps, stops, tedix } from "./setup-runtime";
import { scopeArgs } from "./setup-sign-ins";
import { refreshSetup } from "./setup-state";
import { step } from "./setup-step";
import { connectTool, verifyTool } from "./setup-tool-connection";
import { TOOLS } from "./setup-tool-specs";
import { setVerified, toolFacts, toolRows } from "./setup-tools";
import { enableTasks } from "./setup-tasks";
import { run } from "./shell";
import { T3_DESKTOP_SPEC } from "./t3-target";

export async function runToolAction(
	action: SetupAction,
	id: string,
	{
		confirmRemove,
		openOsInBrowser,
		tasksChanged,
		startRunnersIfStopped,
	}: SetupHost,
): Promise<void> {
	const tool = TOOLS.find((item) => item.id === id);
	if (!tool) return;
	if (action === "run-tasks") return enableTasks(tool, startRunnersIfStopped);
	const { command, desktop } = harnessTarget(tool.id);
	const toolName = desktop ?? tool.name;
	const probeEnv = command
		? { PATH: [dirname(command), harnessPath()].join(delimiter) }
		: undefined;
	const target = { tool, command, desktop, toolName, probeEnv };
	const linkKey = `${DESKTOP_LINK_TOOL}:${tool.id}`;
	if (action === "replace-plugin" && tool.id === "codex" && command) {
		// The published plugin ships no hooks; the one inside this app has
		// them. Swapping plugins keeps the Tedix sign-in, which belongs to the
		// connection, not the plugin.
		await step(linkKey, async (say) => {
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
	if (action === "follow-runs") {
		const source = tool.runEvents;
		if (!source || !command) return;
		return step(`follow-runs:${tool.id}`, async (say) => {
			say(`Asking ${toolName} for its address…`);
			// Read again on every click: the address changes when it is linked anew.
			const found = await readRunEventAddress(command, source);
			const facts = toolFacts[tool.id];
			if (facts?.command === command) facts.runEvents = found;
			if (!found.address) throw new Error(found.problem);
			await openOsInBrowser(followRunsPath(found.address, toolName, source));
			return "Approve the connection in your browser, then come back here.";
		});
	}
	if (action === "verify") {
		await verifyTool(target);
		void readAgentStatus();
		return;
	}
	if (action === DESKTOP_LINK_TOOL && tool.id === "t3") {
		await step(linkKey, async (say) => {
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
		if (steps[linkKey]?.done) await verifyTool(target);
		return refreshSetup(true);
	}
	if (action === DESKTOP_LINK_TOOL && tool.id === "antigravity") {
		await step(linkKey, async (say) => {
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
		if (await connectTool(target)) {
			await readingStatus;
			return readAgentStatus();
		}
		return;
	}
	if (action === "account-sign-in" && tool.accountSignIn && command) {
		const key = `account:${tool.id}`;
		await step(key, async (say) => {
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
						stops[key] = stop;
					},
					timeoutMs: 15 * 60_000,
				}),
			);
			return `Signed in to ${tool.name}.`;
		});
		// The app's own sign-in is the first half of Connect: unless the app
		// is already connected, carry on through install, Tedix sign-in and
		// the verification read without another click.
		if (steps[key]?.done) {
			await readAgentStatus();
			const row = toolRows(agentStatus).find((item) => item.id === tool.id);
			const linked =
				row?.tedix === "added" &&
				row.enabled &&
				row.connection === "signed-in" &&
				row.readVerified;
			if (!linked) await connectTool(target);
		}
		await readingStatus;
		return readAgentStatus();
	}
}
