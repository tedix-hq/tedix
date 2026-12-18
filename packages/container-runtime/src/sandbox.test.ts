import {
	closeSync,
	mkdtempSync,
	mkdirSync,
	openSync,
	readFileSync,
	writeSync,
	writeFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { NativeContainerSandbox } from "./sandbox";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {},
	RpcTarget: class {},
}));
vi.mock("@cloudflare/sandbox", () => ({
	SandboxFileError: { is: () => false },
	Files: class {
		constructor(private container: { root: string }) {}
		async mkdir(path: string, options: { recursive?: boolean } = {}) {
			mkdirSync(this.path(path), options);
		}
		async writeFile(path: string, content: string) {
			writeFileSync(this.path(path), content);
		}
		async remove(path: string) {
			rmSync(this.path(path), { recursive: true, force: true });
		}
		async readFile(path: string) {
			return new Response(readFileSync(this.path(path)));
		}
		private path(path: string) {
			return path.replace("/var/lib/tedix-processes", this.container.root);
		}
	},
}));

const directories: string[] = [];
afterEach(() => {
	for (const path of directories.splice(0))
		rmSync(path, { recursive: true, force: true });
});

function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "tedix-process-"));
	directories.push(directory);
	const root = join(directory, "processes");
	const boot = join(directory, "boot");
	const signals = join(directory, "signals");
	writeFileSync(boot, "boot-one\n");
	const container = {
		root,
		running: true,
		setInactivityTimeout: async () => {},
		exec: async (argv: string[]) => {
			const command = argv.map((value) =>
				value
					.replaceAll("/var/lib/tedix-processes", root)
					.replaceAll("/proc/sys/kernel/random/boot_id", boot),
			);
			if (command[0] === "/bin/sh" && command[1] === "-c") {
				// Run the production scripts. Stub only Linux setsid/liveness/signal
				// syscalls so boot changes and signal targets are deterministic on macOS.
				command[2] = `setsid() { "$@"; }; kill() { [ "$1" = "-0" ] && return 0; printf '%s\\n' "$*" >> '${signals}'; };\n${command[2]}`;
			}
			const result = spawnSync(command[0]!, command.slice(1), {
				encoding: "utf8",
				timeout: 2000,
			});
			return {
				output: async () => ({
					exitCode: result.status ?? 1,
					stdout: new TextEncoder().encode(result.stdout ?? "").buffer,
					stderr: new TextEncoder().encode(result.stderr ?? "").buffer,
				}),
			};
		},
	};
	class Sandbox extends NativeContainerSandbox<{}> {
		protected startOptions() {
			return { image: "test" };
		}
		protected get containerTelemetrySurface() {
			return "test";
		}
	}
	const sandbox = new Sandbox(
		{
			container,
			blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
		} as never,
		{},
	);
	const seed = () => {
		const process = join(root, "one");
		mkdirSync(process, { recursive: true });
		writeFileSync(
			join(process, "process.json"),
			JSON.stringify({
				id: "one",
				command: ["build"],
				cwd: "/workspace",
				startedAt: "2026-10-03T00:00:00Z",
				timeoutMs: null,
			}),
		);
		writeFileSync(join(process, "pid"), "123 boot-one\n");
	};
	return {
		sandbox,
		directory,
		seed,
		changeBoot: () => writeFileSync(boot, "boot-two\n"),
		signals: () => {
			try {
				return readFileSync(signals, "utf8");
			} catch {
				return "";
			}
		},
	};
}

describe("native background process boot identity", () => {
	it("never treats the same PID on a new boot as running, waitable, or signalable", async () => {
		const f = fixture();
		f.seed();
		f.changeBoot();
		const process = (await f.sandbox.getProcess("one"))!;
		expect(await process.status()).toMatchObject({
			state: "error",
			error: { code: "PROCESS_LOST" },
		});
		await expect(process.waitForExit({ timeout: 100 })).rejects.toThrow(
			"outcome is unavailable",
		);
		await process.kill();
		expect(f.signals()).toBe("");
	});
});

it("reads a byte-bounded tail from a 50 MB spool", async () => {
	const { sandbox, directory } = fixture();
	const path = join(directory, "stdout.log");
	const bytes = 50_000_000;
	const suffix = Buffer.from("é done\n");
	const fd = openSync(path, "w");
	try {
		writeSync(fd, suffix, 0, suffix.length, bytes - suffix.length);
	} finally {
		closeSync(fd);
	}
	// Cutting into the two-byte character still counts bytes, not characters.
	await expect(sandbox.readFileTail(path, suffix.length - 1)).resolves.toEqual({
		text: "� done\n",
		bytes,
		truncated: true,
	});
});
