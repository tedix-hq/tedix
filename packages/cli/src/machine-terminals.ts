import { execFile } from "node:child_process";
import {
	mkdir,
	readdir,
	realpath,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	MACHINE_TERMINAL_IDLE_MS,
	MACHINE_TERMINAL_MAX_AGE_MS,
	MACHINE_TERMINALS_PER_MACHINE,
	MACHINE_TERMINALS_PER_REQUESTER,
} from "@tedix/api-contract/schemas/machine-constants";
import { machineWorkspaceAttempt } from "@tedix/api-contract/schemas/machine-grants";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { laneChildEnv } from "./lane-child-env";
import { refusedMachineCommand } from "./lane-machine-refused";
import type { MachineCommandContext } from "./lane-machine-workspace-commands";
import { loginShell } from "./lane-shell-command";
import {
	machineTerminalDaemon,
	type TerminalDaemonConnection,
	TerminalDaemonError,
	withTerminalDaemon,
} from "./machine-terminal-daemon";
import {
	TERMINAL_OUTPUT_MAX_BYTES,
	terminalOutputCut,
	terminalText,
} from "./machine-terminal-output";

/**
 * Live terminals: a program a tedi opens in one call and types into, reads
 * and closes in later ones. Every terminal runs under a small process of its
 * own that keeps the last 4 MiB of output, so it also outlives this runner.
 * Each call starts the terminal program, does one step and ends it.
 *
 * The call id of `terminal_open` names a terminal. The terminal stores that
 * id and who asked for it, and only the same requester may use it. A file per
 * terminal under `machine-terminals/` says which are open and when each was
 * last used, so an idle runner need not start anything to know.
 */

const COLUMNS = 200;
const ROWS = 50;
/** Output still arriving is waited for until it pauses this long. */
const QUIET_MS = 400;
/** How long opening and typing wait for the output that follows. */
const FOLLOW_MS = 3_000;
const STEP_TIMEOUT_MS = 45_000;
const CALL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const UNKNOWN_WRITE =
	"Unknown whether this was typed: the terminal did not confirm it. Read the terminal before you send it again";

/**
 * Ends the terminal after its longest life even when no runner is left to do
 * it. The sleeper shares the terminal's session, so it ends with the program.
 */
const LIFETIME_GUARD = `self=$$; (sleep ${MACHINE_TERMINAL_MAX_AGE_MS / 1_000}; kill -HUP $self; sleep 5; kill -KILL $self) </dev/null >/dev/null 2>&1 & exec "$@"`;

/**
 * A shell that shows and runs exactly what was typed: no line editor, no
 * history to recall from and no aliases from the owner's settings. The login
 * shell that starts it has already read the owner's PATH.
 */
function plainShell(shell: string): string {
	const options = shell.endsWith("/zsh")
		? "-f -i +o zle +o bang_hist +o prompt_sp"
		: "--noprofile --norc --noediting +H -i";
	return `unset HISTFILE; export PS1='$ '; exec ${shell} ${options}`;
}

type Owner = { type: string; id: string };
interface Terminal {
	/** The name the terminal program gave it. */
	kept: string;
	/** The call that opened it. */
	id: string;
	owner: Owner;
	startedAt: number;
	end: number;
	exitCode: number | null;
}

export type MachineTerminals = ReturnType<typeof createMachineTerminals>;

export function createMachineTerminals(options: {
	configDir: string;
	home?: string;
	env?: NodeJS.ProcessEnv;
	/** The terminal program; unpacked from the CLI when omitted. */
	daemon?: string;
	/** Where the terminals' sockets are; the same folder after a restart. */
	socketDir?: string;
	log?: (event: string, reason: string) => void;
}) {
	const env = laneChildEnv(options.env ?? process.env);
	const home = options.home ?? homedir();
	const folder = join(options.configDir, "machine-terminals");
	const marker = (id: string) => join(folder, id);
	const scope = `tedix:${options.configDir}`;
	const writes = new Map<string, Promise<unknown>>();
	let opening: Promise<unknown> = Promise.resolve();
	let setup: Promise<{ path: string; env: NodeJS.ProcessEnv }> | undefined;

	/** A failed set-up is tried again by the next call. */
	const ready = () =>
		(setup ??= (async () => ({
			path: options.daemon ?? (await machineTerminalDaemon(options.configDir)),
			env: { ...env, TMPDIR: options.socketDir ?? (await userTemporary()) },
		}))().catch((error: unknown) => {
			setup = undefined;
			throw error;
		}));

	async function step<T>(
		use: (connection: TerminalDaemonConnection) => Promise<T>,
	): Promise<T> {
		return withTerminalDaemon(
			{ ...(await ready()), timeoutMs: STEP_TIMEOUT_MS },
			use,
		);
	}

	async function list(connection: TerminalDaemonConnection) {
		const { terminals } = await connection.request("ptyList", { scope }).done;
		return (Array.isArray(terminals) ? terminals : []).flatMap(
			(entry): Terminal[] => {
				const tag = isRecord(entry) ? entry.tag : undefined;
				if (!isRecord(entry) || !isRecord(tag) || !isRecord(tag.owner))
					return [];
				return [
					{
						kept: String(entry.id),
						id: String(tag.id),
						owner: { type: String(tag.owner.type), id: String(tag.owner.id) },
						startedAt: Number(entry.startedAt),
						end: Number(entry.end),
						exitCode:
							typeof entry.exitCode === "number" ? entry.exitCode : null,
					},
				];
			},
		);
	}

	const owns = (terminal: Terminal, owner: Owner) =>
		terminal.owner.type === owner.type && terminal.owner.id === owner.id;

	function requester(context?: MachineCommandContext): Owner {
		if (!context?.requestedBy)
			throw new Error("A terminal needs to know who asked for it");
		return context.requestedBy;
	}

	/** The caller's own open terminal; a use counts against the idle limit. */
	async function own(
		connection: TerminalDaemonConnection,
		id: string,
		context?: MachineCommandContext,
	): Promise<Terminal> {
		const owner = requester(context);
		const terminal = (await list(connection)).find((entry) => entry.id === id);
		if (!terminal) {
			await rm(marker(id), { force: true });
			throw new Error(
				"This terminal is no longer open: it was closed, reached a time limit or ended when the computer restarted",
			);
		}
		if (!owns(terminal, owner)) throw new Error("Terminal not found");
		const now = new Date();
		await utimes(marker(id), now, now).catch(() => {});
		return terminal;
	}

	async function closeKept(
		connection: TerminalDaemonConnection,
		terminal: Terminal,
	) {
		await connection
			.request("ptyClose", { scope, id: terminal.kept })
			.done.catch((error: unknown) => {
				if (!(error instanceof TerminalDaemonError && error.code === "ENOENT"))
					throw error;
			});
		await rm(marker(terminal.id), { force: true });
	}

	async function open(
		input: MachineToolInput,
		cwd: string,
		context: MachineCommandContext,
	): Promise<string> {
		const owner = requester(context);
		return step(async (connection) => {
			let open = await list(connection);
			const own = () => open.filter((terminal) => owns(terminal, owner));
			// One whose program already ended makes room before anything is refused.
			const ended = own().find((terminal) => terminal.exitCode !== null);
			if (
				ended &&
				(own().length >= MACHINE_TERMINALS_PER_REQUESTER ||
					open.length >= MACHINE_TERMINALS_PER_MACHINE)
			) {
				await closeKept(connection, ended);
				open = open.filter((terminal) => terminal !== ended);
			}
			if (own().length >= MACHINE_TERMINALS_PER_REQUESTER)
				throw new Error(
					`You already have ${own().length} open terminals here, the most allowed. Close one first: ${own()
						.map((terminal) => terminal.id)
						.join(", ")}`,
				);
			if (open.length >= MACHINE_TERMINALS_PER_MACHINE)
				throw new Error(
					`This computer already has ${open.length} open terminals, the most allowed. Try again when one is closed`,
				);
			await mkdir(folder, { recursive: true, mode: 0o700 });
			await writeFile(marker(context.callId), "", { mode: 0o600 });
			const shell = loginShell(env);
			const output = follow();
			const request = connection.request(
				"pty",
				{
					argv: [
						"/bin/sh",
						"-c",
						LIFETIME_GUARD,
						"tedix-terminal",
						shell,
						"-lc",
						input.command === undefined
							? plainShell(shell)
							: String(input.command),
					],
					cwd,
					env: {
						TERM: "dumb",
						PAGER: "cat",
						GIT_PAGER: "cat",
					},
					inheritEnv: true,
					cols: COLUMNS,
					rows: ROWS,
					keep: { scope, tag: { id: context.callId, owner } },
				},
				{ onEvent: output.onEvent },
			);
			output.until(request.done);
			await output.started;
			await output.settled(FOLLOW_MS);
			request.cancel();
			return [
				`terminal: ${context.callId}`,
				`folder: ${cwd}`,
				...(await output.report()),
			].join("\n");
		}).catch(async (error: unknown) => {
			// It may have opened before the step failed; then the sweep finds it.
			if (!(error instanceof TerminalDaemonError && error.code === "lost"))
				await rm(marker(context.callId), { force: true });
			throw error;
		});
	}

	async function write(
		input: MachineToolInput,
		context?: MachineCommandContext,
	) {
		const key = input.key;
		const typed =
			key === "ctrl_c"
				? "\x03"
				: key === "ctrl_d"
					? "\x04"
					: `${String(input.text).replaceAll("\n", "\r")}\r`;
		return step(async (connection) => {
			const terminal = await own(connection, String(input.terminal), context);
			if (terminal.exitCode !== null)
				throw new Error(
					`Nothing was typed: the program in this terminal has ended with exit code ${terminal.exitCode}`,
				);
			const output = follow();
			const request = connection.request(
				"ptyAttach",
				{ scope, id: terminal.kept, from: terminal.end },
				{ onEvent: output.onEvent },
			);
			output.until(request.done);
			await output.started;
			let sent = false;
			try {
				const writing = connection.request(
					"ptyWrite",
					{ target: request.id },
					{ payload: Buffer.from(typed) },
				);
				await writing.done;
				sent = true;
				// Answered by the terminal itself, in order, so the text has arrived.
				await connection.request("ptyForeground", { target: request.id }).done;
			} catch (error) {
				const code = error instanceof TerminalDaemonError ? error.code : "lost";
				if (code !== "EBADF") throw new Error(UNKNOWN_WRITE);
				if (!sent)
					throw new Error(
						"Nothing was typed: the program in this terminal has ended",
					);
			}
			try {
				await output.settled(FOLLOW_MS);
				request.cancel();
				return [
					key ? `pressed: ${key}` : "typed: yes",
					...(await output.report()),
				].join("\n");
			} catch {
				return "typed: yes\nThe output that followed could not be read; use terminal_read";
			}
		});
	}

	/** Types in the order the calls came, one after the other per terminal. */
	function queueWrite(
		input: MachineToolInput,
		context?: MachineCommandContext,
	): Promise<string> {
		const id = String(input.terminal);
		const work = (writes.get(id) ?? Promise.resolve())
			.catch(() => {})
			.then(() => write(input, context));
		writes.set(id, work);
		const forget = () => {
			if (writes.get(id) === work) writes.delete(id);
		};
		work.then(forget, forget);
		return work;
	}

	/** Closes these terminals, whoever opened them. */
	async function close(ids: string[]) {
		if (ids.length === 0) return;
		await step(async (connection) => {
			const open = await list(connection);
			for (const id of ids) {
				const terminal = open.find((entry) => entry.id === id);
				if (terminal) await closeKept(connection, terminal);
				else await rm(marker(id), { force: true });
			}
		});
		options.log?.("machine-terminals-closed", String(ids.length));
	}

	/** The terminals this machine holds open, by the call that opened each. */
	async function ids(): Promise<string[]> {
		return (await readdir(folder).catch(() => [] as string[])).filter((name) =>
			CALL_ID.test(name),
		);
	}

	return {
		ids,
		close,

		/** Closes what passed a time limit, or every terminal when `all`. */
		async sweep(all = false) {
			const open = await ids();
			const now = Date.now();
			const due: string[] = [];
			for (const id of open) {
				const info = await stat(marker(id)).catch(() => undefined);
				if (
					all ||
					(info &&
						(now - info.mtimeMs > MACHINE_TERMINAL_IDLE_MS ||
							now - info.birthtimeMs > MACHINE_TERMINAL_MAX_AGE_MS))
				)
					due.push(id);
			}
			await close(due);
		},

		/**
		 * After a start: forget terminals a restart of the computer ended, and
		 * take back any that lost their file. A machine that never opened a
		 * terminal starts nothing.
		 */
		async reconcile() {
			if (!(await stat(folder).catch(() => undefined))) return;
			const known = new Set(await ids());
			const open = await step(list);
			for (const terminal of open)
				if (!known.delete(terminal.id) && CALL_ID.test(terminal.id))
					await writeFile(marker(terminal.id), "", { mode: 0o600 });
			for (const id of known) await rm(marker(id), { force: true });
		},

		handlers(location: (input: MachineToolInput) => Promise<string>) {
			return {
				async terminal_open(
					input: MachineToolInput,
					context?: MachineCommandContext,
				) {
					requester(context);
					if (machineWorkspaceAttempt(input.workspace))
						throw new Error(
							"A task's own checkout takes no live terminal, because its commands must stay in the sandbox",
						);
					const refused =
						input.command === undefined
							? undefined
							: refusedMachineCommand(String(input.command));
					if (refused) throw new Error(`Refused: ${refused}`);
					const cwd = await realpath(
						input.workspace === undefined && input.folder === undefined
							? home
							: await location(input),
					);
					// One at a time, so two calls cannot both take the last place.
					const work = opening
						.catch(() => {})
						.then(() => open(input, cwd, context!));
					opening = work;
					return work;
				},

				async terminal_write(
					input: MachineToolInput,
					context?: MachineCommandContext,
				) {
					const refused =
						input.text === undefined
							? undefined
							: refusedMachineCommand(String(input.text));
					if (refused) throw new Error(`Refused: ${refused}`);
					return queueWrite(input, context);
				},

				async terminal_read(
					input: MachineToolInput,
					context?: MachineCommandContext,
				) {
					return step(async (connection) => {
						const terminal = await own(
							connection,
							String(input.terminal),
							context,
						);
						const output = follow();
						const request = connection.request(
							"ptyAttach",
							{ scope, id: terminal.kept, from: Number(input.offset ?? 0) },
							{ onEvent: output.onEvent },
						);
						output.until(request.done);
						await output.started;
						await output.replayed(Number(input.waitSeconds ?? 0) * 1_000);
						request.cancel();
						return (await output.report()).join("\n");
					});
				},

				async terminal_close(
					input: MachineToolInput,
					context?: MachineCommandContext,
				) {
					return step(async (connection) => {
						await closeKept(
							connection,
							await own(connection, String(input.terminal), context),
						);
						return "Closed the terminal and ended the program in it";
					});
				},
			};
		},
	};
}

/**
 * The folder macOS gives this user for temporary files. Asked of the system
 * and not read from the environment, so a runner started another way still
 * finds the terminals an earlier one opened.
 */
async function userTemporary(): Promise<string> {
	if (process.platform !== "darwin") return tmpdir();
	const { stdout } = await promisify(execFile)("/usr/bin/getconf", [
		"DARWIN_USER_TEMP_DIR",
	]);
	return stdout.trim();
}

/** Collects one terminal's output from the events of an open attachment. */
function follow() {
	const chunks: Buffer[] = [];
	let from = 0;
	let next = 0;
	let end = 0;
	let dropped = 0;
	/** Output the terminal dropped while it was read; the next read says so. */
	let gap = false;
	let exitCode: number | undefined;
	let failure: unknown;
	let finished = false;
	let lastOutputAt = Date.now();
	let changed = Promise.withResolvers<void>();
	const start = Promise.withResolvers<void>();
	start.promise.catch(() => {});
	const notify = () => {
		changed.resolve();
		changed = Promise.withResolvers<void>();
	};
	const size = () => next - from;
	const full = () => gap || size() > TERMINAL_OUTPUT_MAX_BYTES;
	const wait = async (ms: number) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			changed.promise,
			new Promise<void>((done) => {
				timer = setTimeout(done, Math.max(ms, 0));
			}),
		]);
		clearTimeout(timer);
	};
	/** Until output pauses, the answer is full, the program ends or time is up. */
	const settled = async (ms: number) => {
		const deadline = Date.now() + ms;
		const quietFrom = Date.now();
		while (!finished && !full()) {
			const now = Date.now();
			const quietAt = Math.max(lastOutputAt, quietFrom) + QUIET_MS;
			if (now >= deadline || (size() > 0 && now >= quietAt)) return;
			await wait(Math.min(deadline, size() > 0 ? quietAt : deadline) - now);
		}
	};
	return {
		started: start.promise,
		settled,
		onEvent(event: Record<string, unknown>, bytes: Buffer) {
			if (event.kind === "started") start.resolve();
			else if (event.kind === "attached") {
				from = next = Number(event.from);
				end = Number(event.end);
				dropped = Number(event.skipped);
				start.resolve();
			} else if (event.kind === "output" && !full()) {
				if (Number(event.offset) > next) gap = true;
				else {
					chunks.push(Buffer.from(bytes));
					next += bytes.length;
					lastOutputAt = Date.now();
				}
			}
			notify();
		},
		until(done: Promise<Record<string, unknown>>) {
			done
				.then(
					(result) => {
						exitCode = Number(result.exitCode);
					},
					(error: unknown) => {
						failure = error;
						start.reject(error);
					},
				)
				.finally(() => {
					finished = true;
					notify();
				});
		},
		/** Everything kept so far; then, if there was none, new output until `ms`. */
		async replayed(ms: number) {
			while (!finished && !full() && next < end) await wait(STEP_TIMEOUT_MS);
			// An ended program's exit code follows its last output at once.
			if (size() > 0 || ms === 0) await settled(size() > 0 ? QUIET_MS : 50);
			else await settled(ms);
		},
		async report(): Promise<string[]> {
			if (failure instanceof TerminalDaemonError && failure.code === "lost")
				throw failure;
			const bytes = Buffer.concat(chunks);
			const cut = terminalOutputCut(bytes, exitCode !== undefined);
			const more = cut < bytes.length && full();
			return [
				exitCode === undefined || more
					? "status: running"
					: `status: ended with exit code ${exitCode}`,
				`offset: ${from}`,
				`next offset: ${from + cut}`,
				...(dropped > 0
					? [
							`dropped: ${dropped} older bytes before this offset are no longer kept`,
						]
					: []),
				...(more || gap ? ["more: yes, read again from the next offset"] : []),
				"output:",
				terminalText(bytes.subarray(0, cut)) || "(no new output)",
			];
		},
	};
}
