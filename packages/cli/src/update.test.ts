import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, spyOn, test, vi } from "bun:test";
import { startCliUpdates } from "./supervise-command";
import {
	reloadSupervisorAfterUpdate,
	systemLaunchctl,
} from "./supervise-launch-agent";
import { SUPERVISOR_UPDATE_PID } from "@tedix/api-contract/utils/desktop-shell";
import { runUpdateCommand, type UpdateRuntime } from "./update";
import { installNewerRelease, runRollbackCommand } from "./update-install";

/** A release always newer than the CLI under test, whatever its own version. */
const NEXT_VERSION = "99.0.0";

function script(version: string): string {
	return `#!/bin/sh\nprintf '%s\\n' '${version}'\n`;
}

function fixture(options?: {
	artifactBody?: string;
	assetSize?: number;
	homebrewManaged?: boolean;
	version?: string;
	scriptBody?: string;
	chunkDelayMs?: number;
	stallAfterFirst?: boolean;
}) {
	const root = mkdtempSync(join(tmpdir(), "tedix-update-"));
	const installDir = join(root, "bin");
	const configDir = join(root, "config");
	const installPath = join(installDir, "tedix");
	const version = options?.version ?? NEXT_VERSION;
	const body = options?.scriptBody ?? script(version);
	const artifactBody = options?.artifactBody ?? body;
	const os = process.platform === "darwin" ? "darwin" : process.platform;
	const arch = process.arch === "arm64" ? "arm64" : "x64";
	const name = `tedix-${version}-${os}-${arch}`;
	mkdirSync(installDir, { recursive: true });
	if (options?.homebrewManaged) {
		const cellarDir = join(root, "Cellar", "tedix", "0.1.0", "bin");
		const cellarPath = join(cellarDir, "tedix");
		mkdirSync(cellarDir, { recursive: true });
		writeFileSync(cellarPath, script("0.1.0"), { mode: 0o755 });
		chmodSync(cellarPath, 0o755);
		symlinkSync(cellarPath, installPath);
	} else {
		writeFileSync(installPath, script("0.1.0"), { mode: 0o755 });
		chmodSync(installPath, 0o755);
	}
	const requests = new Map<string, number>();
	const requestDetails: Array<{
		cacheControl: string | null;
		path: string;
		search: string;
	}> = [];
	let server: Bun.Server<undefined>;
	server = Bun.serve({
		// Bind IPv4 explicitly: the default wildcard :: socket is dual-stack,
		// so a foreign 127.0.0.1 listener can coexist on the same port and
		// shadow the fixture's replies for IPv4 fetches (macOS delivers to the
		// more specific address). Owning 127.0.0.1 keeps the port exclusively
		// the fixture's.
		hostname: "127.0.0.1",
		port: 0,
		fetch(request): Response {
			const url = new URL(request.url);
			const path = url.pathname;
			requestDetails.push({
				cacheControl: request.headers.get("cache-control"),
				path,
				search: url.search,
			});
			requests.set(path, (requests.get(path) ?? 0) + 1);
			const baseUrl = `http://127.0.0.1:${server.port}`;
			if (path === "/latest.json") {
				return Response.json({
					manifestUrl: `${baseUrl}/releases/${version}/manifest.json`,
					schemaVersion: 1,
					sourceSha: "a".repeat(40),
					version,
				});
			}
			if (path === `/releases/${version}/manifest.json`) {
				return Response.json({
					assets: [
						{
							name,
							sha256: createHash("sha256").update(body).digest("hex"),
							size: options?.assetSize ?? Buffer.byteLength(body),
							url: `${baseUrl}/releases/${version}/${name}`,
						},
					],
					schemaVersion: 1,
					sourceSha: "a".repeat(40),
					version,
				});
			}
			if (path === `/releases/${version}/${name}`) {
				let cancelled = false;
				return new Response(
					new ReadableStream({
						async start(controller) {
							const bytes = new TextEncoder().encode(artifactBody);
							if (options?.chunkDelayMs || options?.stallAfterFirst) {
								for (let i = 0; i < bytes.length; i += 4) {
									if (cancelled) return;
									controller.enqueue(bytes.slice(i, i + 4));
									if (options.stallAfterFirst) return;
									await Bun.sleep(options.chunkDelayMs ?? 0);
								}
							} else controller.enqueue(bytes);
							controller.close();
						},
						cancel() {
							cancelled = true;
						},
					}),
				);
			}
			return new Response("Not Found", { status: 404 });
		},
	});
	const runtime: UpdateRuntime = {
		baseUrl: `http://127.0.0.1:${server.port}`,
		configDir,
		installPath,
		standalone: true,
		// The product still makes its three attempts, without the 500 ms and
		// 1500 ms waits between them: a test never spends its deadline asleep.
		retryDelaysMs: [0, 0],
	};
	return {
		close() {
			server.stop(true);
			rmSync(root, { force: true, recursive: true });
		},
		installPath,
		cachePath: join(configDir, "update-check.json"),
		requests,
		requestDetails,
		runtime,
		version,
		metadata() {
			const baseUrl = `http://127.0.0.1:${server.port}`;
			const latest = {
				manifestUrl: `${baseUrl}/releases/${version}/manifest.json`,
				schemaVersion: 1,
				sourceSha: "a".repeat(40),
				version,
			};
			const manifest = {
				assets: [
					{
						name,
						sha256: createHash("sha256").update(body).digest("hex"),
						size: options?.assetSize ?? Buffer.byteLength(body),
						url: `${baseUrl}/releases/${version}/${name}`,
					},
				],
				schemaVersion: 1,
				sourceSha: "a".repeat(40),
				version,
			};
			return { latest, manifest };
		},
	};
}

describe("CLI update lifecycle", () => {
	test("a hung launchctl call returns a timeout failure", () => {
		const run = systemLaunchctl("/bin/sh", 100);

		expect(run(["-c", "trap '' TERM; exec sleep 2"])).toEqual({
			status: 1,
			output: "launchctl timed out after 100 ms",
		});
	});

	test.skipIf(process.platform !== "darwin")(
		"a manual upgrade leaves a cooperating LaunchAgent in charge of its runners",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "tedix-supervisor-update-"));
			const calls: string[] = [];
			try {
				writeFileSync(join(dir, SUPERVISOR_UPDATE_PID), "1234");
				await reloadSupervisorAfterUpdate(
					"/fixture/tedix",
					true,
					([verb]) => {
						calls.push(verb!);
						return {
							status: 0,
							output: "program = /fixture/tedix\npid = 1234\nstate = running",
						};
					},
					{ TEDIX_CONFIG_DIR: dir },
				);
				expect(calls).toEqual(["print"]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	test("the supervisor retries a failed check after five minutes, then resumes hourly checks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-supervisor-update-"));
		const stamp = join(dir, "supervisor-update-check");
		let checks = 0;
		vi.useFakeTimers();
		const stop = startCliUpdates(
			{ TEDIX_CONFIG_DIR: dir },
			() => {},
			async () => {
				if (++checks === 1) throw new Error("version smoke test failed");
				return { outcome: "current", version: NEXT_VERSION };
			},
		);
		try {
			vi.advanceTimersByTime(0);
			await Promise.resolve();
			expect(checks).toBe(1);
			expect(existsSync(stamp)).toBe(false);
			vi.advanceTimersByTime(5 * 60_000 - 1);
			expect(checks).toBe(1);
			vi.advanceTimersByTime(1);
			await Promise.resolve();
			expect(checks).toBe(2);
			expect(existsSync(stamp)).toBe(true);
			vi.advanceTimersByTime(60 * 60_000 - 1);
			expect(checks).toBe(2);
			vi.advanceTimersByTime(1);
			await Promise.resolve();
			expect(checks).toBe(3);
		} finally {
			stop();
			vi.useRealTimers();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a stalled release probe reports partial output and leaves the installed version intact", async () => {
		const test = fixture();
		const pending = Promise.withResolvers<number>();
		test.runtime.versionTimeoutMs = 10;
		test.runtime.spawnVersionProbe = (path) => {
			const installed = path === test.installPath;
			return {
				exited: installed ? Promise.resolve(0) : pending.promise,
				kill: () => pending.resolve(137),
				stdout: new Response(installed ? "0.1.0" : NEXT_VERSION).body!,
				stderr: new Response("starting\nstill busy").body!,
			};
		};
		try {
			await expect(installNewerRelease(test.runtime)).rejects.toThrow(
				/timed out.*stdout="99\.0\.0".*stderr="starting\\nstill busy"/,
			);
			expect(readFileSync(test.installPath, "utf8")).toBe(script("0.1.0"));
		} finally {
			test.close();
		}
	});

	test("installs and rolls back while retaining an atomic previous point", async () => {
		const test = fixture();
		const previous = `${test.installPath}.previous`;
		const output = spyOn(console, "log").mockImplementation(() => {});
		// Which release sits at a path is read from its bytes and mode. The
		// update and the rollback each still run their binary for real, through
		// the product's own bounded version probe. Running the files again from
		// the test added four processes that nothing bounds: when the test
		// deadline passes inside Bun.spawnSync, the runner kills that child and
		// the assertion reports an empty version for a correct rollback.
		const expectRelease = (path: string, version: string) => {
			expect(readFileSync(path, "utf8")).toBe(script(version));
			expect(statSync(path).mode & 0o111).toBe(0o111);
		};
		const lastResult = () => JSON.parse(String(output.mock.calls.at(-1)?.[0]));
		try {
			await runUpdateCommand(
				{
					check: false,
					force: false,
					json: true,
					version: test.version,
				},
				test.runtime,
			);
			expect(lastResult()).toMatchObject({
				changed: true,
				previous: true,
				version: test.version,
			});
			expectRelease(test.installPath, test.version);
			expectRelease(previous, "0.1.0");

			await runRollbackCommand({ json: true }, test.runtime);
			// The version the rollback reports is what the previous binary printed.
			expect(lastResult()).toEqual({
				changed: true,
				path: test.installPath,
				version: "0.1.0",
			});
			expectRelease(test.installPath, "0.1.0");
			expectRelease(previous, test.version);
			expect(readdirSync(dirname(test.installPath)).sort()).toEqual([
				"tedix",
				"tedix.previous",
			]);
		} finally {
			output.mockRestore();
			test.close();
		}
	});

	test("bounds streamed artifacts and leaves the active binary intact", async () => {
		const body = script(NEXT_VERSION);
		const test = fixture({
			artifactBody: `${body}unexpected`,
			assetSize: Buffer.byteLength(body),
		});
		try {
			await expect(
				runUpdateCommand(
					{
						check: false,
						force: false,
						json: true,
						version: test.version,
					},
					test.runtime,
				),
			).rejects.toThrow(/size mismatch|exceeded its declared size/);
			expect(readFileSync(test.installPath, "utf8")).toBe(script("0.1.0"));
			expect(existsSync(`${test.installPath}.previous`)).toBe(false);
		} finally {
			test.close();
		}
	});

	test("takes over a lock whose process is gone or that is overdue, then installs", async () => {
		for (const held of [
			{ pid: 2 ** 22 - 1, startedAt: new Date().toISOString() },
			{ pid: process.pid, startedAt: "2020-01-01T00:00:00.000Z" },
		]) {
			const test = fixture();
			const output = spyOn(console, "error").mockImplementation(() => {});
			try {
				const lock = `${test.installPath}.update.lock`;
				writeFileSync(lock, `${JSON.stringify(held)}\n`, { mode: 0o600 });
				await runUpdateCommand(
					{ check: false, force: false, json: true, version: test.version },
					test.runtime,
				);
				expect(output).toHaveBeenCalledWith(
					expect.stringContaining("taking over stale update lock"),
				);
				expect(existsSync(lock)).toBe(false);
				expect(readFileSync(test.installPath, "utf8")).not.toBe(
					script("0.1.0"),
				);
			} finally {
				output.mockRestore();
				test.close();
			}
		}
	});
});
