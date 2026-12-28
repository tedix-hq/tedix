import { SandboxFileError, type Files } from "@cloudflare/sandbox";
import { RpcTarget } from "cloudflare:workers";
import {
	commandOutput,
	DEFAULT_MAX_BYTES,
	type SandboxCommand,
	type SandboxExecOptions,
} from "./container-exec";

const PROCESS_ROOT = "/var/lib/tedix-processes";
const LOG_TAIL_BYTES = 64 * 1024;

export type NativeProcessStatus =
	| {
			state: "running";
			id?: string;
			pid?: number;
			command: readonly string[];
			startedAt: string;
	  }
	| {
			state: "starting";
			id?: string;
			pid?: number;
			command: readonly string[];
			startedAt: string;
			endedAt?: string;
	  }
	| {
			state: "exited";
			id?: string;
			pid?: number;
			command: readonly string[];
			startedAt: string;
			endedAt: string;
			exit: { code: number; timedOut: boolean; signal?: number };
	  }
	| {
			state: "error";
			id?: string;
			pid?: number;
			command: readonly string[];
			startedAt: string;
			endedAt: string;
			error: { message: string; code?: string };
	  };

export interface NativeProcessOutput {
	exitCode: number;
	stdout: string;
	stderr: string;
	truncated: boolean;
	timedOut: boolean;
	signal?: number;
}

export interface NativeProcess {
	readonly id: string;
	status(): Promise<NativeProcessStatus>;
	output(options?: {
		encoding?: "utf8";
		maxBytes?: number;
		timeout?: number;
	}): Promise<NativeProcessOutput>;
	logSnapshot(): Promise<{
		stdout: string;
		stderr: string;
		truncated: boolean;
	}>;
	kill(signal?: number): Promise<void>;
	waitForExit(options?: { timeout?: number }): Promise<void>;
	waitForPort(port: number, options?: { timeout?: number }): Promise<void>;
}

type ProcessRecord = {
	id: string;
	command: string[];
	cwd: string;
	startedAt: string;
	timeoutMs: number | null;
};

type ProcessSnapshot = {
	record: ProcessRecord;
	state: "starting" | "running" | "exited" | "lost";
	pid?: number;
	exitCode?: number;
	endedAt?: string;
};

const RUN_SCRIPT = `dir=$1; timeout_ms=$2; shift 2
echo "$$ $(cat /proc/sys/kernel/random/boot_id)" >"$dir/supervisor"
setsid sh -c '
  echo "$$ $(cat /proc/sys/kernel/random/boot_id)" >"$0/pid"
  if [ "$1" -gt 0 ]; then
    seconds=$(awk "BEGIN { print $1 / 1000 }")
    shift
    timeout -k 5 "$seconds" "$@"
  else
    shift
    exec "$@"
  fi
' "$dir" "$timeout_ms" "$@" >"$dir/stdout.log" 2>"$dir/stderr.log"
code=$?
date -u +%Y-%m-%dT%H:%M:%S.%3NZ >"$dir/ended-at.tmp"
mv "$dir/ended-at.tmp" "$dir/ended-at"
echo "$code" >"$dir/exit-code.tmp" && mv "$dir/exit-code.tmp" "$dir/exit-code"`;

// A restored disk can contain a PID now owned by another process. Match the
// kernel boot identity in the same shell invocation as every liveness/signal check.
const CURRENT_PROCESS_SCRIPT = `current() {
  read -r pid boot 2>/dev/null <"$1" &&
    [ "$boot" = "$(cat /proc/sys/kernel/random/boot_id)" ]
}`;

const ACTIVE_PROCESS_SCRIPT = `${CURRENT_PROCESS_SCRIPT}
for dir in "$1"/*; do
  [ -f "$dir/process.json" ] && [ ! -e "$dir/exit-code" ] || continue
  if { current "$dir/supervisor" && kill -0 "$pid" 2>/dev/null; } ||
     { current "$dir/pid" && kill -0 "$pid" 2>/dev/null; }; then
    printf 'active\\n'
    exit 0
  fi
done
exit 0`;

const STATUS_SCRIPT = `${CURRENT_PROCESS_SCRIPT}
dir=$1
[ -f "$dir/process.json" ] || exit 4
if [ -e "$dir/exit-code" ]; then printf 'exited %s\\n' "$(cat "$dir/exit-code")"
elif [ ! -e "$dir/pid" ]; then echo starting
elif current "$dir/pid" && kill -0 "$pid" 2>/dev/null; then printf 'running %s\\n' "$pid"
elif [ -e "$dir/exit-code" ]; then printf 'exited %s\\n' "$(cat "$dir/exit-code")"
else echo lost
fi
cat "$dir/process.json"
printf '\\n'
[ ! -e "$dir/ended-at" ] || cat "$dir/ended-at"`;

const WAIT_SCRIPT = `${CURRENT_PROCESS_SCRIPT}
dir=$1; dead_checks=0; checks=0
while [ ! -e "$dir/exit-code" ]; do
  if [ -e "$dir/pid" ]; then
    current "$dir/pid" || exit 4
    # The child can exit before the supervisor writes its atomic exit record.
    if ! kill -0 "$pid" 2>/dev/null; then
      dead_checks=$((dead_checks + 1))
      [ "$dead_checks" -lt 40 ] || exit 4
    else
      dead_checks=0
    fi
  fi
  # Short commands usually end within the first second.
  checks=$((checks + 1))
  if [ "$checks" -le 20 ]; then sleep 0.05; else sleep 0.2; fi
done`;

const KILL_SCRIPT = `${CURRENT_PROCESS_SCRIPT}
dir=$1; signal=$2
[ ! -e "$dir/exit-code" ] || exit 0
current "$dir/pid" || exit 0
kill -0 "$pid" 2>/dev/null || exit 0
kill -s "$signal" -- "-$pid"`;

function processDirectory(id: string): string {
	if (!/^[a-zA-Z0-9._-]{1,128}$/.test(id))
		throw new Error("Invalid process id");
	return `${PROCESS_ROOT}/${id}`;
}

export class ProcessStore {
	constructor(
		private readonly container: Container,
		private readonly files: Files,
	) {}

	async start(
		id: string,
		command: SandboxCommand,
		options: SandboxExecOptions = {},
	): Promise<ManagedProcess> {
		const dir = processDirectory(id);
		await this.files.mkdir(PROCESS_ROOT, { recursive: true });
		try {
			await this.files.mkdir(dir);
		} catch (error) {
			if (!SandboxFileError.is(error) || error.code !== "EEXIST") throw error;
			throw new Error(`Process ${id} already exists`);
		}
		const record: ProcessRecord = {
			id,
			command: [...command],
			cwd: options.cwd ?? "/workspace",
			startedAt: new Date().toISOString(),
			timeoutMs: options.timeout ?? null,
		};
		try {
			await this.files.writeFile(`${dir}/process.json`, JSON.stringify(record));
			await this.container.exec(
				[
					"/bin/sh",
					"-c",
					RUN_SCRIPT,
					"tedix-run",
					dir,
					String(options.timeout ?? 0),
					...command,
				],
				{
					cwd: record.cwd,
					env: options.env,
					stdout: "ignore",
					stderr: "ignore",
				},
			);
		} catch (error) {
			await this.files.remove(dir, { recursive: true, force: true });
			throw error;
		}
		return new ManagedProcess(this, id);
	}

	async get(id: string): Promise<ManagedProcess | null> {
		return (await this.snapshot(id)) ? new ManagedProcess(this, id) : null;
	}

	async remove(id: string): Promise<void> {
		await this.files.remove(processDirectory(id), {
			recursive: true,
			force: true,
		});
	}

	async hasActiveProcesses(): Promise<boolean> {
		const result = await commandOutput(this.container, [
			"/bin/sh",
			"-c",
			ACTIVE_PROCESS_SCRIPT,
			"active-processes",
			PROCESS_ROOT,
		]);
		if (result.exitCode !== 0)
			throw new Error(result.stderr || "Process activity check failed");
		return result.stdout.trim() === "active";
	}

	async snapshot(id: string): Promise<ProcessSnapshot | null> {
		const dir = processDirectory(id);
		const result = await commandOutput(this.container, [
			"/bin/sh",
			"-c",
			STATUS_SCRIPT,
			"status",
			dir,
		]);
		if (result.exitCode === 4) return null;
		if (result.exitCode !== 0)
			throw new Error(result.stderr || "Process status failed");
		const [statusLine = "lost", recordLine = "{}", endedAt] =
			result.stdout.split("\n");
		const record = JSON.parse(recordLine) as ProcessRecord;
		const [state, value] = statusLine.split(" ");
		if (state === "running") return { record, state, pid: Number(value) };
		if (state === "starting") return { record, state };
		if (state === "exited") {
			return {
				record,
				state,
				exitCode: Number(value),
				endedAt: endedAt || undefined,
			};
		}
		return { record, state: "lost", endedAt: endedAt || undefined };
	}

	async status(id: string): Promise<NativeProcessStatus> {
		const snapshot = await this.snapshot(id);
		if (!snapshot) throw new Error(`Process ${id} was not found`);
		const base = {
			command: snapshot.record.command,
			startedAt: snapshot.record.startedAt,
		};
		if (snapshot.state === "running" || snapshot.state === "starting") {
			return { ...base, state: snapshot.state };
		}
		const endedAt = snapshot.endedAt ?? new Date().toISOString();
		if (snapshot.state === "lost") {
			return {
				...base,
				state: "error",
				endedAt,
				error: {
					message: "Process ended without an exit record",
					code: "PROCESS_LOST",
				},
			};
		}
		const code = snapshot.exitCode ?? 1;
		return {
			...base,
			state: "exited",
			endedAt,
			exit: { code, timedOut: code === 124 },
		};
	}

	async wait(id: string, timeout = 60_000): Promise<void> {
		const abort = new AbortController();
		const timer = setTimeout(() => abort.abort(), timeout);
		try {
			const result = await commandOutput(
				this.container,
				["/bin/sh", "-c", WAIT_SCRIPT, "wait", processDirectory(id)],
				{ signal: abort.signal },
			);
			if (result.exitCode !== 0)
				throw new Error(`Process ${id} outcome is unavailable`);
		} catch (error) {
			if (abort.signal.aborted) throw new ProcessWaitTimeoutError(timeout);
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	async kill(id: string, signal = 15): Promise<void> {
		const snapshot = await this.snapshot(id);
		if (!snapshot || snapshot.state !== "running" || !snapshot.pid) return;
		const result = await commandOutput(this.container, [
			"/bin/sh",
			"-c",
			KILL_SCRIPT,
			"kill",
			processDirectory(id),
			String(signal),
		]);
		if (result.exitCode !== 0)
			throw new Error(result.stderr || `Failed to kill ${id}`);
	}

	async output(
		id: string,
		options: { maxBytes?: number; timeout?: number } = {},
	): Promise<NativeProcessOutput> {
		await this.wait(id, options.timeout ?? 10 * 60 * 1000);
		const status = await this.status(id);
		const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		const read = async (name: string) => {
			const response = await this.files.readFile(
				`${processDirectory(id)}/${name}`,
			);
			const bytes = new Uint8Array(await response.arrayBuffer());
			const truncated = bytes.byteLength > maxBytes;
			return {
				text: new TextDecoder().decode(
					truncated ? bytes.slice(-maxBytes) : bytes,
				),
				truncated,
			};
		};
		const [stdout, stderr] = await Promise.all([
			read("stdout.log"),
			read("stderr.log"),
		]);
		return {
			exitCode: status.state === "exited" ? status.exit.code : 1,
			stdout: stdout.text,
			stderr: stderr.text,
			truncated: stdout.truncated || stderr.truncated,
			timedOut: status.state === "exited" && status.exit.timedOut,
		};
	}

	async logSnapshot(
		id: string,
	): Promise<{ stdout: string; stderr: string; truncated: boolean }> {
		// A status probe must not wait for a long-running build to exit. Read the
		// files as they exist now, keeping the RPC result bounded.
		const read = async (name: string) => {
			const result = await commandOutput(this.container, [
				"/bin/sh",
				"-c",
				`file=$1; limit=$2
[ -f "$file" ] || exit 0
bytes=$(wc -c < "$file")
[ "$bytes" -le "$limit" ] || printf truncated >&2
tail -c "$limit" "$file"`,
				"log-tail",
				`${processDirectory(id)}/${name}`,
				String(LOG_TAIL_BYTES),
			]);
			if (result.exitCode !== 0)
				throw new Error(result.stderr || `Failed to read ${name}`);
			return { text: result.stdout, truncated: result.stderr === "truncated" };
		};
		const [stdout, stderr] = await Promise.all([
			read("stdout.log"),
			read("stderr.log"),
		]);
		return {
			stdout: stdout.text,
			stderr: stderr.text,
			truncated: stdout.truncated || stderr.truncated,
		};
	}

	async waitForPort(port: number, timeout = 60_000): Promise<void> {
		const deadline = Date.now() + timeout;
		const expiry = new AbortController();
		// A stalled fetch may ignore the abort, so expiry also ends the wait itself.
		const expired = new Promise<false>((resolve) => {
			expiry.signal.addEventListener("abort", () => resolve(false), {
				once: true,
			});
		});
		const timer = setTimeout(() => expiry.abort(), timeout);
		try {
			while (Date.now() < deadline && !expiry.signal.aborted) {
				if (await Promise.race([this.probePort(port, expiry.signal), expired]))
					return;
				const remaining = deadline - Date.now();
				if (remaining > 0)
					await new Promise((resolve) =>
						setTimeout(resolve, Math.min(250, remaining)),
					);
			}
		} finally {
			clearTimeout(timer);
		}
		throw new Error(`Port ${port} did not become ready within ${timeout}ms`);
	}

	/** Never rejects, and releases the response body even after the wait ended. */
	private async probePort(port: number, signal: AbortSignal): Promise<boolean> {
		try {
			const response = await this.container
				.getTcpPort(port)
				.fetch(new Request("http://container/", { method: "HEAD", signal }));
			await response.body?.cancel();
			return response.status < 500;
		} catch {
			return false;
		}
	}
}

export class ProcessWaitTimeoutError extends Error {
	constructor(readonly timeout: number) {
		super(`Process did not exit within ${timeout}ms`);
		this.name = "ProcessWaitTimeoutError";
	}
}

export class ManagedProcess extends RpcTarget {
	constructor(
		private readonly store: ProcessStore,
		readonly id: string,
	) {
		super();
	}

	status(): Promise<NativeProcessStatus> {
		return this.store.status(this.id);
	}

	output(options?: { encoding?: "utf8"; maxBytes?: number; timeout?: number }) {
		return this.store.output(this.id, options);
	}

	logSnapshot() {
		return this.store.logSnapshot(this.id);
	}

	kill(signal?: number): Promise<void> {
		return this.store.kill(this.id, signal);
	}

	waitForExit(options: { timeout?: number } = {}): Promise<void> {
		return this.store.wait(this.id, options.timeout);
	}

	waitForPort(port: number, options: { timeout?: number } = {}): Promise<void> {
		return this.store.waitForPort(port, options.timeout);
	}
}
