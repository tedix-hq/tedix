import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import { installDesktopPlugin } from "./setup-desktop-plugin";
import { prepareDevinConnection } from "./setup-devin";
import { SetupListError } from "./setup-list";
import { agentStatus } from "./setup-routing-status";
import { must, steps, stops, tedix } from "./setup-runtime";
import {
	readLocalSignIns,
	revokeReplacedSignIns,
	scopeArgs,
} from "./setup-sign-ins";
import { step } from "./setup-step";
import type { Tool } from "./setup-tool-specs";
import {
	checkedAccounts,
	checkOpenCode,
	setVerified,
	toolFacts,
	toolRows,
	verificationTarget,
} from "./setup-tools";
import { run } from "./shell";
import { checkedTedixAccount } from "./tool-connection";

export interface ToolTarget {
	tool: Tool;
	command: string | undefined;
	desktop: string | undefined;
	toolName: string;
	probeEnv: { PATH: string } | undefined;
}

export function verifyTool({
	tool,
	command,
	toolName,
	probeEnv,
}: ToolTarget): Promise<void> {
	return step(`verify:${tool.id}`, async (say) => {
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
}

// One Connect adds Tedix, reuses a working sign-in when possible, and
// verifies the connection from inside the tool.
export async function connectTool(target: ToolTarget): Promise<boolean> {
	const { tool, command, desktop, toolName, probeEnv } = target;
	if (!tool.signIn || !command || toolFacts[tool.id]?.signInWorks === false)
		return false;
	const key = `${DESKTOP_LINK_TOOL}:${tool.id}`;
	if (steps[key]?.working || steps[`verify:${tool.id}`]?.working) return false;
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
				stops[key] = stop;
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
	if (steps[key]?.done) await verifyTool(target);
	return true;
}
