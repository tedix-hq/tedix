import { randomBytes } from "node:crypto";
import { mkdirSync, openSync } from "node:fs";
import { readdir, realpath, rm, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { MACHINE_COMMAND_DEFAULT_TIMEOUT_SECONDS } from "@tedix/api-contract/schemas/machine-constants";
import type {
	BrowserAccess,
	MachineToolInput,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import { MACHINE_ASK_OWNER_MARK } from "@tedix/api-contract/schemas/machine-grants";
import type { attemptCheckouts } from "./attempt-checkout";
import {
	checkoutCommandIsolation,
	verifyCheckoutCommandStart,
} from "./lane-machine-command-isolation";
import { refusedMachineCommand } from "./lane-machine-refused";
import {
	t3CommandReceipt,
	watchThreadLaunch,
} from "./integrations/t3-code/command-receipt";
import { watchCodingCliSession } from "./integrations/coding-cli-session";
import type { ChatTurnFile } from "./machine-chat-files";
import { runShellCommand } from "./lane-shell-command";

export type MachineCommandContext = {
	callId: string;
	/** Who asked, as the server names them. */
	requestedBy?: { type: "user" | "tedi"; id: string };
	signal?: AbortSignal;
	onChatText?: (text: string) => void;
	commandSession?: string;
	browserOrganizationId?: string;
	browserMessageAt?: number;
	browserAccess?: BrowserAccess;
	largePicture?: true;
	/** The files of a chat reply, read when the reply starts. */
	chatFiles?: () => Promise<ChatTurnFile[]>;
	checkoutIsolation?: boolean;
	/** Only in the sandbox of the Attempt the named workspace belongs to. */
	attemptIsolation?: boolean;
	/** Asks Tedix whether the call may still start here; throws when it may not. */
	recheck?: () => Promise<void>;
};

type SessionWatch = {
	stdout?: (chunk: string) => void;
	stderr?: (chunk: string) => void;
	finish: (output: string, code: number | null) => Promise<string>;
};

/** Told after a failed command, so the tedi knows how to reach the owner. */
const SANDBOX_NOTE = `This ran in the checkout sandbox: no network, no files outside the checkout and its temporary folder ($TMPDIR), and only basic tools, Git, Bun and the TypeScript checker start (run a script with bash file.sh or bun file.ts). Vite+ tests, the formatter and the repository's lint gates need a call of their own: bunx vp test run <file>, bun run format <files>, bun run lint:repo or bun scripts/<gate>.ts, with at most a cd before and a filter such as tail after. If the task needs more, run the same command with "${MACHINE_ASK_OWNER_MARK}" at its end to ask the Mac's owner.`;

const CONTAINER_NOTE =
	"This ran on a copy of the checkout in a Linux container: no network, no files of this Mac, and the packages of main's lockfile. Changes to files the checkout already has come back; new files do not. Only the lint gates get the migration snapshots in packages/db/drizzle.";

function statusLine(
	ran: Awaited<ReturnType<typeof runShellCommand>>,
	seconds: number,
) {
	return ran.cancelled
		? "Stopped"
		: ran.timedOut
			? `Stopped after ${seconds} seconds (the timeout)`
			: ran.exitCode === null
				? `Ended by signal ${ran.signal}`
				: `Exit code ${ran.exitCode}`;
}

const COMMAND_LOG_IDLE_MS = 24 * 60 * 60_000;
const MAX_COMMAND_SESSIONS = 1_000;

export function machineWorkspaceCommands(options: {
	configDir: string;
	home: string;
	env: NodeJS.ProcessEnv;
	location: (input: MachineToolInput) => Promise<string>;
	attempts: ReturnType<typeof attemptCheckouts>;
}) {
	const { configDir, home, env, location, attempts } = options;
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
			// The sandbox holds what these text rules can only ask for.
			const refused = context?.attemptIsolation
				? undefined
				: refusedMachineCommand(command);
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
				if (context?.attemptIsolation) {
					await removeOldLogs();
					const ran = await attempts.runCommand(
						String(input.workspace),
						command,
						{
							timeoutMs: seconds * 1_000,
							signal,
							openOutputLog,
							onStart: (read) => {
								output = read;
							},
						},
						context.recheck,
					);
					return [
						statusLine(ran, seconds),
						...(ran.commit
							? [`Committed: the checkout is now at ${ran.commit}`]
							: []),
						...(ran.commitProblem ? [ran.commitProblem] : []),
						...(ran.changed?.length
							? [`Changed in the checkout: ${ran.changed.join(", ")}`]
							: []),
						...(ran.exitCode === 0
							? []
							: [ran.changed ? CONTAINER_NOTE : SANDBOX_NOTE]),
						ran.output || "(no output)",
					].join("\n");
				}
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
				const launch: SessionWatch | undefined =
					!isolation && input.background === true && context?.onChatText
						? (watchThreadLaunch(command, context.onChatText) ??
							watchCodingCliSession(command, context.onChatText))
						: undefined;
				const ran = await runShellCommand(command, {
					onStdout: launch?.stdout,
					onStderr: launch?.stderr,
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
				const status = statusLine(ran, seconds);
				const proof =
					isolation && ran.cwd === cwd ? `Isolated checkout: ${cwd}\n` : "";
				const result = isolation
					? ran.output
					: await t3CommandReceipt(
							command,
							launch
								? await launch.finish(ran.output, ran.exitCode)
								: ran.output,
						);
				return `${status}\n${proof}${result || "(no output)"}`;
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
