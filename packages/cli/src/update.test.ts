import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, spyOn, test, vi } from "bun:test";
import { startCliUpdates } from "./supervise-command";
import {
	leaveUtilityClamp,
	reloadSupervisorAfterUpdate,
	SUPERVISOR_HANDOFF_ENV,
	systemLaunchctl,
} from "./supervise-launch-agent";
import { SUPERVISOR_UPDATE_PID } from "@tedix/api-contract/utils/desktop-shell";
import { runUpdateCommand, type UpdateRuntime } from "./update";
import { installNewerRelease, runRollbackCommand } from "./update-install";

/** A release always newer than the CLI under test, whatever its own version. */
const NEXT_VERSION = "99.0.0";
const INSTALLED_VERSION = "0.1.0";
const updateOptions = {
	check: false,
	force: false,
	json: true,
	version: NEXT_VERSION,
};

function script(version: string): string {
	return `#!/bin/sh\nprintf '%s\\n' '${version}'\n`;
}

function fixture(extraArtifactBytes = "") {
	const root = mkdtempSync(join(tmpdir(), "tedix-update-"));
	const installDir = join(root, "bin");
	const installPath = join(installDir, "tedix");
	mkdirSync(installDir);
	writeFileSync(installPath, script(INSTALLED_VERSION), { mode: 0o755 });

	const name = `tedix-${NEXT_VERSION}-${process.platform}-${process.arch}`;
	const releasePath = `/releases/${NEXT_VERSION}`;
	const manifestPath = `${releasePath}/manifest.json`;
	const assetPath = `${releasePath}/${name}`;
	const metadata = {
		schemaVersion: 1,
		sourceSha: "a".repeat(40),
		version: NEXT_VERSION,
	};
	const expectedBody = script(NEXT_VERSION);
	const server = Bun.serve({
		// A wildcard IPv6 socket can share its port with an IPv4 listener on macOS.
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server): Response {
			const path = new URL(request.url).pathname;
			if (path === "/latest.json") {
				return Response.json({
					...metadata,
					manifestUrl: new URL(manifestPath, server.url).href,
				});
			}
			if (path === manifestPath) {
				return Response.json({
					...metadata,
					assets: [
						{
							name,
							sha256: createHash("sha256").update(expectedBody).digest("hex"),
							size: Buffer.byteLength(expectedBody),
							url: new URL(assetPath, server.url).href,
						},
					],
				});
			}
			if (path === assetPath) {
				if (!extraArtifactBytes) return new Response(expectedBody);
				// Keep the stream open after the first chunk so Bun cannot size it.
				return new Response(
					new ReadableStream({
						async start(controller) {
							const encoder = new TextEncoder();
							controller.enqueue(encoder.encode(expectedBody));
							await Bun.sleep(5);
							controller.enqueue(encoder.encode(extraArtifactBytes));
							controller.close();
						},
					}),
				);
			}
			return new Response("Not Found", { status: 404 });
		},
	});
	const runtime: UpdateRuntime = {
		baseUrl: server.url.origin,
		configDir: join(root, "config"),
		installPath,
		standalone: true,
		retryDelaysMs: [0, 0],
	};
	return {
		[Symbol.dispose]() {
			server.stop(true);
			rmSync(root, { force: true, recursive: true });
		},
		installPath,
		runtime,
	};
}

describe("CLI update lifecycle", () => {
	test("a hung launchctl call returns a timeout failure", () => {
		const run = systemLaunchctl("/bin/sh", 100);

		const result = run(["-c", "trap '' TERM; exec sleep 2"]);
		expect(result.status).not.toBe(0);
		expect(result.output).toMatch(/timed out/i);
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

	test.skipIf(process.platform !== "darwin")(
		"a clamped supervisor has launchd start it again as an Interactive job, once",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "tedix-supervisor-clamp-"));
			const calls: string[] = [];
			const env = { TEDIX_CONFIG_DIR: dir, XPC_SERVICE_NAME: "submitted.job" };
			const deps = {
				clamped: () => true,
				installed: join(dir, "not-installed.plist"),
				run: ([verb]: string[]) => {
					calls.push(verb!);
					const loaded = calls.includes("bootstrap");
					return { status: verb === "print" && !loaded ? 1 : 0, output: "" };
				},
				release: () => calls.push("release"),
			};
			try {
				expect(await leaveUtilityClamp({ ...env }, deps)).toBe("handed-off");
				// The lock is free before the new job can ask for it.
				expect(calls.indexOf("release")).toBeLessThan(
					calls.indexOf("bootstrap"),
				);
				const plist = readFileSync(
					join(dir, "supervisor", "host-agent.plist"),
					"utf8",
				);
				expect(plist).toContain("<string>Interactive</string>");
				expect(plist).toContain(SUPERVISOR_HANDOFF_ENV);
				calls.length = 0;
				expect(
					await leaveUtilityClamp(
						{ ...env, [SUPERVISOR_HANDOFF_ENV]: "1" },
						deps,
					),
				).toBe("stayed");
				expect(calls).toEqual([]);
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
		using release = fixture();
		const pending = Promise.withResolvers<number>();
		release.runtime.versionTimeoutMs = 10;
		release.runtime.spawnVersionProbe = (path) => {
			const installed = path === release.installPath;
			return {
				exited: installed ? Promise.resolve(0) : pending.promise,
				kill: () => pending.resolve(137),
				stdout: new Response(installed ? INSTALLED_VERSION : NEXT_VERSION)
					.body!,
				stderr: new Response("starting\nstill busy").body!,
			};
		};
		await expect(installNewerRelease(release.runtime)).rejects.toThrow(
			/timed out.*stdout="99\.0\.0".*stderr="starting\\nstill busy"/,
		);
		expect(readFileSync(release.installPath, "utf8")).toBe(
			script(INSTALLED_VERSION),
		);
	});

	test("installs and rolls back past a dead updater's lock, retaining an executable previous release", async () => {
		using release = fixture();
		const { installPath, runtime } = release;
		const previous = `${installPath}.previous`;
		const output = spyOn(console, "log").mockImplementation(() => {});
		// Inspect the files without spawning extra, unbounded version probes.
		const expectRelease = (path: string, version: string) => {
			expect(readFileSync(path, "utf8")).toBe(script(version));
			expect(statSync(path).mode & 0o111).toBe(0o111);
		};
		const lastResult = () => JSON.parse(String(output.mock.calls.at(-1)?.[0]));
		try {
			await runUpdateCommand(updateOptions, runtime);
			expect(lastResult()).toMatchObject({ version: NEXT_VERSION });
			expectRelease(installPath, NEXT_VERSION);
			expectRelease(previous, INSTALLED_VERSION);

			writeFileSync(
				`${installPath}.update.lock`,
				JSON.stringify({
					pid: 2 ** 22 - 1,
					startedAt: new Date().toISOString(),
				}),
				{ flag: "wx", mode: 0o600 },
			);
			await runRollbackCommand({ json: true }, runtime);
			expect(lastResult()).toMatchObject({ version: INSTALLED_VERSION });
			expectRelease(installPath, INSTALLED_VERSION);
			expectRelease(previous, NEXT_VERSION);
			expect(readdirSync(dirname(installPath)).sort()).toEqual([
				"tedix",
				"tedix.previous",
			]);
		} finally {
			output.mockRestore();
		}
	});

	test("bounds streamed artifacts and leaves the active binary intact", async () => {
		using release = fixture("unexpected");
		await expect(
			runUpdateCommand(updateOptions, release.runtime),
		).rejects.toThrow("exceeded its declared size");
		expect(readFileSync(release.installPath, "utf8")).toBe(
			script(INSTALLED_VERSION),
		);
		expect(existsSync(`${release.installPath}.previous`)).toBe(false);
	});

	test("installs despite an overdue lock whose process is still alive", async () => {
		using release = fixture();
		const lock = `${release.installPath}.update.lock`;
		writeFileSync(
			lock,
			JSON.stringify({
				pid: process.pid,
				startedAt: "2020-01-01T00:00:00.000Z",
			}),
			{ mode: 0o600 },
		);
		await runUpdateCommand(updateOptions, release.runtime);
		expect(readFileSync(release.installPath, "utf8")).toBe(
			script(NEXT_VERSION),
		);
		expect(existsSync(lock)).toBe(false);
	});
});
