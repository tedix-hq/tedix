import { macControlAvailable } from "./machine-mac";
import { desktopBrowserAvailable } from "./machine-browser";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import {
	isMachineTerminalTool,
	isMachineWriteTool,
	MACHINE_CHAT_FILES_FEATURE,
	MACHINE_CHAT_TURN_TOOL,
	MACHINE_CODEX_CHAT_TURN_TOOL,
	MACHINE_HOME_TOOL_NAMES,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
	MACHINE_READ_TOOL_NAMES,
	MACHINE_REVIEW_TOOL,
	MACHINE_WRITE_TOOL_NAMES,
	type StoredMachineToolName,
} from "@tedix/api-contract/schemas/machine-tool-names";
import { agentTraits } from "./agent-traits";
import { supportsMachineImageRead } from "./lane-machine-home";
import { agentInstalled } from "./machine-chat-turn";
import { linkedMachineDevice } from "./machine-device";
import { supportsMachineTerminals } from "./machine-terminal-daemon";
import { readRunnerDuties } from "./supervise-runner-records";
import { runnerKey, type RunnerDuty } from "./supervise-runner-schema";

/**
 * With a connection open, calls arrive over it. The machine still asks once a
 * minute, which picks up a call the server could not push.
 */
export const MACHINE_TOOL_CONNECTED_MS = 60_000;

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export interface MachineToolsIdentity {
	machineName: string;
	/** The tools this machine accepts; empty when no saved runner serves them. */
	machineTools: (StoredMachineToolName | typeof MACHINE_CHAT_FILES_FEATURE)[];
	/** True when the owner switched the write tools on for this machine. */
	write: boolean;
	approvedFolders?: Readonly<Record<string, string>>;
	/** The saved runner that serves machine tools, when one does. */
	serving?: { key: string; workspace: string; organization: string };
	/** The device this Mac is linked as in the serving organization. */
	deviceId?: string;
}

/**
 * Who this machine is to a tedi, from the saved runner settings. Machine
 * tools are served under one runner's settings and sign-in, by a process of
 * their own: the codex runner's when one is enabled, else the first enabled
 * runner's in the saved list.
 */
export function machineToolsIdentity(
	env: NodeJS.ProcessEnv,
	duties?: RunnerDuty[],
): MachineToolsIdentity {
	let saved = duties;
	if (!saved)
		try {
			saved = readRunnerDuties(env);
		} catch {
			saved = [];
		}
	const enabled = saved.filter((duty) => duty.enabled);
	const duty =
		enabled.find((entry) => agentTraits(entry.executor).prefersMachineTools) ??
		enabled[0];
	const name =
		duty?.machineName ??
		enabled.find(
			(entry) => entry.organization === duty?.organization && entry.machineName,
		)?.machineName;
	// A linked Mac is known by the name it was linked under, which stays
	// apart from any other Mac of the same name.
	const device = linkedMachineDevice(env, duty?.organization);
	return {
		machineName:
			device?.name ??
			((name ?? hostname().split(".")[0] ?? "").trim().slice(0, 100) ||
				"machine"),
		...(device ? { deviceId: device.deviceId } : {}),
		machineTools: duty
			? [
					...MACHINE_READ_TOOL_NAMES,
					MACHINE_LOCAL_CHAT_TURN_TOOL,
					MACHINE_CHAT_FILES_FEATURE,
					// Chat replies on the owner's own plan.
					...(agentInstalled("claude", env) ? [MACHINE_CHAT_TURN_TOOL] : []),
					...(agentInstalled("codex", env)
						? [MACHINE_CODEX_CHAT_TURN_TOOL]
						: []),
					...(duty.machineWriteMode === "allow"
						? [
								...(agentInstalled("claude", env) ? [MACHINE_REVIEW_TOOL] : []),
								...MACHINE_HOME_TOOL_NAMES.filter(
									(name) => name !== "read_image" || supportsMachineImageRead,
								),
								...MACHINE_WRITE_TOOL_NAMES.filter((name) =>
									name === "control_mac"
										? macControlAvailable()
										: name === "browser_tab"
											? desktopBrowserAvailable()
											: !isMachineTerminalTool(name) ||
												supportsMachineTerminals(),
								),
							]
						: []),
				]
			: [],
		write: duty?.machineWriteMode === "allow",
		...(duty
			? {
					serving: {
						key: runnerKey(duty),
						workspace: duty.workspace,
						organization: duty.organization,
					},
					...(duty.machineFolders
						? { approvedFolders: duty.machineFolders }
						: {}),
				}
			: {}),
	};
}

export function machineServingPath(env: NodeJS.ProcessEnv) {
	return join(
		env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix"),
		"machine-tools",
		"serving.json",
	);
}

/** Where the serving process says it is running a call, for the supervisor. */
export function machineRunningCallPath(env: NodeJS.ProcessEnv) {
	return join(dirname(machineServingPath(env)), "running-call.json");
}

export type MachineWritePolicy = "allow" | "off" | "unavailable";

function servingWritePolicy(
	env: NodeJS.ProcessEnv,
	identity: MachineToolsIdentity,
	now: number,
): MachineWritePolicy | undefined {
	try {
		const status = JSON.parse(readFileSync(machineServingPath(env), "utf8"));
		if (
			status.identity === JSON.stringify(identity) &&
			Number.isSafeInteger(status.pid) &&
			status.pid > 0 &&
			now - status.at <= MACHINE_TOOL_CONNECTED_MS + 30_000 &&
			alive(status.pid) &&
			(status.writePolicy === "allow" ||
				status.writePolicy === "off" ||
				status.writePolicy === "unavailable")
		)
			return typeof status.writePolicyExpiresAt === "number" &&
				now >= status.writePolicyExpiresAt
				? "unavailable"
				: status.writePolicy;
	} catch {}
}

/**
 * The write tools stay listed unless the organization policy is known to be
 * off. While the serving process restarts or cannot read the policy, a call
 * waits in the queue instead of being refused as a tool this machine lacks.
 * The server and the serving process each check the policy before a write runs.
 */
export function reportedMachineToolsIdentity(
	env: NodeJS.ProcessEnv,
	now = Date.now(),
) {
	const identity = machineToolsIdentity(env);
	if (!identity.write || servingWritePolicy(env, identity, now) !== "off")
		return identity;
	return {
		...identity,
		write: false,
		machineTools: identity.machineTools.filter(
			(tool) => !isMachineWriteTool(tool),
		),
	};
}

export function machineWriteUnavailable(
	env: NodeJS.ProcessEnv,
	scope?: { workspace: string; organization: string },
	now = Date.now(),
): string | undefined {
	const identity = machineToolsIdentity(env);
	if (!identity.write)
		return 'Set machineWriteMode to "allow" on the runner that serves machine tools';
	if (
		scope &&
		(identity.serving?.organization !== scope.organization ||
			identity.serving?.workspace !== scope.workspace)
	)
		return "Machine tools are serving a different workspace or organization";
	const policy = servingWritePolicy(env, identity, now);
	return policy
		? machineWritePolicyReason(policy)
		: "The machine-tools connection is not serving";
}

export function machineWritePolicyReason(
	policy: MachineWritePolicy,
): string | undefined {
	if (policy === "off")
		return "Machine write tools are disabled by the organization runner policy";
	if (policy === "unavailable")
		return "The organization runner policy could not be read";
}
