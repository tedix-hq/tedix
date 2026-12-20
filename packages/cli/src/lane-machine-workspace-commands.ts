import { randomBytes } from "node:crypto";
import { mkdirSync, openSync } from "node:fs";
import { readdir, realpath, rm, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { MACHINE_COMMAND_DEFAULT_TIMEOUT_SECONDS } from "@tedix/api-contract/schemas/machine-constants";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	checkoutCommandIsolation,
	verifyCheckoutCommandStart,
} from "./lane-machine-command-isolation";
import { refusedMachineCommand } from "./lane-machine-refused";
import { runShellCommand } from "./lane-shell-command";

export type MachineCommandContext = {
	callId: string;
	signal?: AbortSignal;
	onChatText?: (text: string) => void;
	commandSession?: string;
	checkoutIsolation?: boolean;
};

const COMMAND_LOG_IDLE_MS = 24 * 60 * 60_000;
const MAX_COMMAND_SESSIONS = 1_000;

export function machineWorkspaceCommands(options: {
	configDir: string;
	home: string;
	env: NodeJS.ProcessEnv;
	location: (input: MachineToolInput) => Promise<string>;
}) {
	const { configDir, home, env, location } = options;
	const logs = join(configDir, "machine-command-output");
	const workingFolders = new Map<string, string>();
	const commands = new Map<
		string,
		{
			stop: AbortController;
			output: () => string;
			finished: Promise<string>;
		}
	>();
	let lastLogCleanup = 0;
	async function removeOldLogs() {
		const now = Date.now();
		if (now - lastLogCleanup < 60 * 60_000) return;
		lastLogCleanup = now;
		for (const name of await readdir(logs).catch(() => [] as string[])) {
			if (!/^[a-f0-9]{24}\.log$/.test(name)) continue;
			const path = join(logs, name);
			const info = await stat(path).catch(() => undefined);
			if (info && now - info.mtimeMs > COMMAND_LOG_IDLE_MS)
				await rm(path, { force: true }).catch(() => {});
		}
	}
	function openOutputLog() {
		mkdirSync(logs, { recursive: true, mode: 0o700 });
		const path = join(logs, `${randomBytes(12).toString("hex")}.log`);
		return { path, fd: openSync(path, "wx", 0o600) };
	}

	return {
		async run_command(
			input: MachineToolInput,
			context?: MachineCommandContext,
		) {
			const command = String(input.command);
			const isolated = context?.checkoutIsolation === true;
			if (
				isolated &&
				(typeof input.folder !== "string" || input.workspace !== undefined)
			)
				throw new Error("Checkout isolation requires an approved folder");
			const refused = refusedMachineCommand(command);
			if (refused) throw new Error(`Refused: ${refused}`);
			const seconds = Number(
				input.timeoutSeconds ?? MACHINE_COMMAND_DEFAULT_TIMEOUT_SECONDS,
			);
			const stop = new AbortController();
			const signal = context?.signal
				? AbortSignal.any([stop.signal, context.signal])
				: stop.signal;
			let output = () => "";
			const finished = (async () => {
				const base =
					input.workspace === undefined && input.folder === undefined
						? home
						: await location(input);
				const isolation = isolated
					? await checkoutCommandIsolation(base)
					: undefined;
				const key =
					!isolation && context?.commandSession
						? JSON.stringify([
								context.commandSession,
								input.workspace,
								input.folder,
							])
						: undefined;
				const remembered = key && workingFolders.get(key);
				const rememberedFolder =
					remembered && (await realpath(remembered).catch(() => undefined));
				const cwd =
					rememberedFolder &&
					(input.folder === undefined ||
						rememberedFolder === base ||
						rememberedFolder.startsWith(base + sep)) &&
					(await stat(rememberedFolder).catch(() => undefined))?.isDirectory()
						? rememberedFolder
						: await realpath(base);
				await removeOldLogs();
				const ran = await runShellCommand(command, {
					cwd,
					env,
					isolation,
					trackCwd: key !== undefined,
					openOutputLog,
					timeoutMs: seconds * 1_000,
					signal,
					onStart: (read) => {
						output = read;
					},
				});
				if (isolation && !ran.cancelled && !ran.timedOut)
					verifyCheckoutCommandStart(cwd, ran.cwd);
				if (
					key &&
					ran.cwd &&
					ran.cwd !== cwd &&
					!ran.cancelled &&
					!ran.timedOut
				) {
					workingFolders.delete(key);
					workingFolders.set(key, ran.cwd);
					if (workingFolders.size > MAX_COMMAND_SESSIONS) {
						const oldest = workingFolders.keys().next().value;
						if (oldest !== undefined) workingFolders.delete(oldest);
					}
				}
				const status = ran.cancelled
					? "Stopped"
					: ran.timedOut
						? `Stopped after ${seconds} seconds (the timeout)`
						: ran.exitCode === null
							? `Ended by signal ${ran.signal}`
							: `Exit code ${ran.exitCode}`;
				const proof =
					isolation && ran.cwd === cwd ? `Isolated checkout: ${cwd}\n` : "";
				return `${status}\n${proof}${ran.output || "(no output)"}`;
			})();
			if (context)
				commands.set(context.callId, {
					stop,
					output: () => output(),
					finished,
				});
			try {
				return await finished;
			} finally {
				if (context) commands.delete(context.callId);
			}
		},

		async read_command_output({ callId }: MachineToolInput) {
			const command = commands.get(String(callId));
			if (!command)
				return "Command is no longer active on this runner. Read its original result for the final status.";
			return `Command is active\n${command.output() || "(no output yet)"}`;
		},

		async stop_command({ callId }: MachineToolInput) {
			const command = commands.get(String(callId));
			if (!command)
				return "Command is no longer active on this runner. Read its original result for the final status.";
			command.stop.abort();
			return command.finished;
		},
	};
}
