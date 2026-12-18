import {
	createWorkstationLease,
	WORKSTATION_PREVIEW_MAX_BODY_BYTES,
	type WorkstationLease,
} from "@tedix/api-contract/schemas/workstation";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
	symlinkSync,
	realpathSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	mkdirSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as coreStore from "../../core-store";
import type { AppEnv } from "../../types";
import type {
	WorkstationRuntimeBody,
	WorkstationLaunchResult,
} from "../../workstation/computer-body";
import type { NativeProcessStatus as ProcessStatus } from "@tedix/container-runtime/sandbox";
import { CheckoutAdmissionPendingError } from "../../workstation/checkout-lock";
import { WorkstationDispatchUnknownError } from "../../workstation/computer-body";
import { WORKSTATION_PREVIEW_FETCH_TIMEOUT_MS } from "./workstation/preview";
const processMocks = vi.hoisted(() => ({
	ensureCleanRepoTreeForTurn: vi.fn(),
	readRepoSyncStatus: vi.fn(),
	syncRepoIfConfigured: vi.fn(),
}));

const githubCredentialMocks = vi.hoisted(() => ({
	hydrateGitHubCliCredentials: vi.fn(async () => ({
		configured: true,
		status: "brokered",
	})),
	hydrateGitIdentity: vi.fn(async () => ({
		email: "developer@example.com",
		name: "CTO",
	})),
	probeGitHubCliCredentials: async () => ({ status: "valid" }),
}));

const destroySandboxWithTimeout = vi.hoisted(() => vi.fn());

const dbMocks = vi.hoisted(() => ({
	getOrganizationProfile: vi.fn(),
	getWorkstationLeaseBundle: vi.fn(),
	upsertWorkstationLeaseBundle: vi.fn(
		async (_db: unknown, bundle: unknown) => bundle,
	),
	joinWorkstationLease: vi.fn(),
	releaseWorkstationLease: vi.fn(),
}));
const fakeDb = {};

const authorityMocks = vi.hoisted(() => ({
	bindWorkstationLeaseRepositoryAuthority: vi.fn(
		async (_db: unknown, input: unknown) => input,
	),
	getAuthoritativeWorkItemAttempt: vi.fn(async () => ({ id: "attempt-1" })),
	getWorkstationLeaseRowBundle: vi.fn(),
	recordWorkstationLeaseBodyInstance: vi.fn(async () => undefined),
	updateWorkstationLeaseBodyGeneration: vi.fn(async () => undefined),
	updateWorkstationSessionMetadata: vi.fn(),
}));

vi.mock("@cloudflare/sandbox", () => ({
	ProcessWaitTimeoutError: class extends Error {},
}));
vi.mock("cloudflare:workers", () => ({
	DurableObject: class {},
	RpcTarget: class {},
	tracing: { enterSpan: vi.fn((_name: string, run: () => unknown) => run()) },
}));
vi.mock("../../workstation/repo-preflight", () => ({
	ensureCleanRepoTreeForTurn: processMocks.ensureCleanRepoTreeForTurn,
}));
vi.mock("../../workstation/repo-sync", () => processMocks);
vi.mock("../../workstation/github-credentials", () => githubCredentialMocks);
vi.mock("../../workstation/sandbox-destroy", () => ({
	destroySandboxWithTimeout,
}));
vi.mock("@tedix/db/queries/git-commit-aliases", () => ({
	canonicalCommit: async (_db: unknown, sha: string) => sha,
	createCommitResolver: () => ({ canonicalCommit: async (sha: string) => sha }),
}));
vi.mock("@tedix/db/client", () => ({ createDbClient: () => fakeDb }));
vi.mock("@tedix/db/queries/organizations", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/organizations")>()),
	getOrganizationProfile: dbMocks.getOrganizationProfile,
}));
vi.mock("@tedix/db/queries/organization-domains", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organization-domains")
	>()),
	getOrganizationDomain: async () => null,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => authorityMocks);
vi.mock("@tedix/db/queries/workstation-lease-bundle", () => ({
	...authorityMocks,
	getWorkstationLeaseBundle: authorityMocks.getWorkstationLeaseRowBundle,
}));
vi.mock("@tedix/db/queries/workstation-readiness", () => authorityMocks);
vi.mock("@tedix/db/queries/workstation-release", () => authorityMocks);
vi.mock("../../workstation/persistence", () => dbMocks);

import {
	bootstrapInstallInFlight,
	bootstrapInstallLaunchFailedAt,
	repoSyncInFlight,
} from "./workstation/in-flight";
import {
	bootstrapProbeCommand,
	installCommandForLockfile,
	verifiedInstallCommandForLockfile,
} from "./workstation/bootstrap-install";
import {
	probeTool,
	withWorkstationCommitProvenance,
} from "./workstation/process-runtime";
import { isWorkstationRequest } from "./workstation/shared";
import { WORKSTATION_HEADER } from "./workstation/constants";
import { stageWorkstationSpool } from "./workstation/process-evidence";
import { unpreparedCheckoutProbeCommand } from "./workstation/recovery-checkpoint";
import { workstation } from "./workstation/router";
import {
	clearWorkstationReadinessCache,
	prepareWorkstationFast,
} from "./workstation/prepare";
it("omits a blank version so tool metadata can be persisted", async () => {
	const probe = await probeTool(
		async () => ({ ...completeOutput, stdout: "  \n " }),
		"gh --version",
	);
	expect(probe).toStrictEqual({ ok: true });
});

const workdir = "/home/tedi/workstation/repos/tedix/tedix";
const completeOutput = {
	exitCode: 0,
	stdout: "",
	stderr: "",
	timedOut: false,
	truncated: false,
};
const bytes = (text: string) => new TextEncoder().encode(text);
const tediConfig = {
	id: "tedi-1",
	organizationId: "org_tedix",
	slug: "cto",
} as Omit<AppEnv["Variables"]["tediConfig"], "secrets">;

function nativeFixture(
	tediConfigOverrides: Partial<AppEnv["Variables"]["tediConfig"]> = {},
) {
	let currentCommand = "";
	const emptyReadiness =
		"packageJson=0\nnodeModules=0\nlockfile=\nlockfileHash=\ndepsReady=0\n";
	let readiness = emptyReadiness;
	const associations = new Map<string, WorkstationLaunchResult>();
	const processes = new Map<string, typeof handle>();
	let state: ProcessStatus = {
		id: "native-1",
		pid: 123,
		command: ["bash", "-lc", "true"],
		startedAt: new Date().toISOString(),
		state: "running",
	};
	const commandOutput = (command: string, probe: string) => ({
		...completeOutput,
		stdout: command.includes("packageJson=")
			? probe
			: command.includes("rev-parse HEAD")
				? "a".repeat(40)
				: "ready",
	});
	const handle = {
		id: "native-1",
		pid: 123,
		exitCode: Promise.resolve(0),
		status: vi.fn(async () => state),
		output: vi.fn(async () => commandOutput(currentCommand, readiness)),
		waitForLog: vi.fn(async () => ({
			stream: "stdout",
			text: "TEDIX_CHECKOUT_LOCK_ACQUIRED",
			match: "TEDIX_CHECKOUT_LOCK_ACQUIRED",
		})),
		waitForExit: vi.fn(async () => {
			if (state.state === "running")
				state = {
					...state,
					state: "exited",
					endedAt: "2026-09-20T00:00:01Z",
					exit: { code: 0, timedOut: false },
				};
			return state.state === "exited"
				? state.exit
				: { code: 1, timedOut: false };
		}),
		kill: vi.fn(async () => undefined),
	};
	const raw = {
		exec: vi.fn(async (argv: readonly string[]) => ({
			...handle,
			status: vi.fn(async (): Promise<ProcessStatus> => ({
				...state,
				state: "running",
			})),
			waitForExit: vi.fn(async () => ({ code: 0, timedOut: false })),
			output: vi.fn(async () => commandOutput(argv.join(" "), emptyReadiness)),
		})),
		listProcesses: vi.fn(async (): Promise<ProcessStatus[]> => []),
		getProcess: vi.fn(async (id?: string) => processes.get(id ?? "") ?? handle),
		readExecutionAssociation: vi.fn(
			async (id: string) => associations.get(id) ?? null,
		),
		launchExecution: vi.fn(
			async (request: {
				executionId: string;
				argv?: readonly string[];
				metadata?: WorkstationLaunchResult["metadata"];
			}) => {
				currentCommand = request.argv?.join(" ") ?? "";
				const nativeId = currentCommand.includes("/tmp/tedix-checkout-")
					? `native-${request.executionId}`
					: "native-1";
				if (nativeId !== "native-1")
					processes.set(
						nativeId,
						(await raw.exec(request.argv ?? [])) as typeof handle,
					);
				const result: WorkstationLaunchResult = {
					state: "started",
					executionId: request.executionId,
					nativeId,
					metadata: request.metadata,
				};
				associations.set(request.executionId, result);
				return result;
			},
		),
		readFile: vi.fn(async (path: string) => {
			const content = bytes(
				path.endsWith("stdout.log")
					? "root and descendant output\n"
					: "error output\n",
			);
			return { content, size: content.byteLength };
		}),
		readFileTail: vi.fn(async (path: string, limit: number) => {
			const content = path.endsWith("stdout.log")
				? "root and descendant output\n"
				: "error output\n";
			return {
				text: content.slice(Math.max(0, content.length - limit)),
				bytes: content.length,
				truncated: content.length > limit,
			};
		}),
		writeFile: vi.fn(async (_path: string, _content?: unknown) => ({
			success: true,
		})),
		deleteFile: vi.fn(async () => ({ success: true })),
		renamePath: vi.fn(async () => ({ success: true })),
		pathExists: vi.fn(async () => ({ pathExists: true })),
		setOutboundPolicy: vi.fn(async () => undefined),
		snapshotForResume: vi.fn(async () => ({
			status: "saved" as const,
			snapshotId: "native-snapshot",
			expiresAt: "2026-10-30T00:00:00.000Z",
		})),
		destroy: vi.fn(async () => undefined),
		containerFetch: vi.fn(async () => new Response("", { status: 200 })),
	};
	const body = raw as unknown as WorkstationRuntimeBody;
	const storage = {
		get: vi.fn(async (_key: string): Promise<unknown> => null),
		put: vi.fn(
			async (
				_key: string,
				value: unknown,
				_options?: { onlyIf?: { etagDoesNotMatch?: string } },
			): Promise<{ etag: string } | null> => {
				if (value instanceof ReadableStream) {
					if (!knownLengthStreams.has(value))
						throw new Error("Stream must have a known length");
					await new Response(value).arrayBuffer();
				}
				return { etag: "etag" };
			},
		),
		delete: vi.fn(),
		list: vi.fn(async () => ({ objects: [] })),
	};
	const app = new Hono<AppEnv>();
	app.use("*", async (c, next) => {
		c.set("sandbox", body);
		c.set("runtimeBodyLauncher", null);
		c.set("tediConfig", {
			...tediConfig,
			secrets: {},
			...tediConfigOverrides,
		} as AppEnv["Variables"]["tediConfig"]);
		c.set("workstationRuntimeSelection", {
			leaseId: "test-lease",
			workstationId: "test-computer",
			participantTediId: "tedi-1",
		});
		await next();
	});
	app.route("/workstation", workstation);
	const env = {
		TEDI_STORAGE: storage,
		BACKUP_BUCKET_NAME: "fictional-workstation-bucket",
		ENVIRONMENT: "production",
	} as unknown as AppEnv["Bindings"];
	const requestRaw = (
		path: string,
		input: Record<string, unknown>,
		headers: Record<string, string> = {},
	) =>
		app.request(
			`https://tedi/workstation/${path}`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", ...headers },
				body: JSON.stringify(input),
			},
			env,
		);
	const request = async (...args: Parameters<typeof requestRaw>) => {
		const response = await requestRaw(...args);
		return { status: response.status, body: (await response.json()) as any };
	};
	const add = (id = "job", context: Record<string, unknown> = {}) =>
		associations.set(id, {
			state: "started",
			executionId: id,
			nativeId: "native-1",
			metadata: {
				command: "echo test",
				cwd: workdir,
				timeoutMs: 5000,
				context,
			},
		});
	return {
		body,
		requestRaw,
		env,
		setReadiness: (value: string) => {
			readiness = value;
		},
		raw,
		handle,
		storage,
		request,
		add,
		associations,
		finish: (
			exit: Extract<ProcessStatus, { state: "exited" }>["exit"] = {
				code: 0,
				timedOut: false,
			},
		) => {
			state = {
				...state,
				state: "exited",
				endedAt: "2026-09-20T00:00:01Z",
				exit,
			};
		},
	};
}
const knownLengthStreams = new WeakSet<ReadableStream>();
beforeEach(() => {
	vi.stubGlobal(
		"FixedLengthStream",
		class extends TransformStream<Uint8Array, Uint8Array> {
			constructor(expected: number) {
				let seen = 0;
				super({
					transform(chunk, controller) {
						seen += chunk.byteLength;
						if (seen > expected) throw new Error("length mismatch");
						controller.enqueue(chunk);
					},
					flush() {
						if (seen !== expected) throw new Error("length mismatch");
					},
				});
				knownLengthStreams.add(this.readable);
			}
		},
	);
	vi.clearAllMocks();
	destroySandboxWithTimeout.mockResolvedValue({
		completed: true,
		timedOut: false,
	});
	dbMocks.getWorkstationLeaseBundle.mockResolvedValue(null);
	authorityMocks.getWorkstationLeaseRowBundle.mockResolvedValue(null);
	processMocks.readRepoSyncStatus.mockResolvedValue({
		configured: true,
		status: "updated",
		branch: "main",
		workdir,
		repoUrl: "https://github.com/tedix/tedix.git",
		treePreflight: { startSha: "a".repeat(40), turnKey: "turn" },
	});
	processMocks.ensureCleanRepoTreeForTurn.mockResolvedValue({
		at: "2026-09-20T00:00:00Z",
		outcome: "clean",
		startSha: "a".repeat(40),
		turnKey: "turn",
		branch: "main",
		workdir,
	});
	repoSyncInFlight.clear();
	bootstrapInstallInFlight.clear();
	bootstrapInstallLaunchFailedAt.clear();
	clearWorkstationReadinessCache();
});

it("uploads exact buffered binary bytes", async () => {
	const f = nativeFixture();
	const content = new Uint8Array([0, 255, 128, 13, 10]);
	f.raw.readFile.mockResolvedValue({ content, size: content.byteLength });
	await stageWorkstationSpool(
		f.body,
		f.storage as unknown as R2Bucket,
		"/spool",
		"key",
	);
	expect(f.storage.put).toHaveBeenCalledWith("key", content, expect.anything());
});

describe("native process lifecycle and artifacts", () => {
	it("returns bounded tails and total bytes for a running job without reading the spools", async () => {
		const f = nativeFixture();
		f.add();
		const response = await f.request("process/status", {
			processId: "job",
			tailBytes: 16,
		});
		expect(response.body.job).toMatchObject({
			running: true,
			stdoutTail: "scendant output\n",
			stdoutBytes: 27,
			stdoutTruncated: true,
			stderrTail: "error output\n",
			stderrBytes: 13,
			stderrTruncated: false,
		});
		expect(f.raw.readFile).not.toHaveBeenCalled();
	});

	it("returns missing separately from an unknown native observation", async () => {
		const f = nativeFixture();
		const missing = await f.request("process/status", { processId: "absent" });
		expect(missing.body.found).toBe(false);
		f.raw.readExecutionAssociation.mockRejectedValueOnce(new Error("offline"));
		const offline = await f.request("process/status", { processId: "job" });
		expect(offline.body.observation).toBe("unavailable");
		f.add();
		f.raw.getProcess.mockRejectedValue(new Error("stale incarnation"));
		const stale = await f.request("process/status", { processId: "job" });
		expect(stale.body.job.observation).toBe("unavailable");
		expect(stale.body.job.running).toBe(false);
		expect(stale.body.job.terminal).toBe(false);
		expect(f.raw.launchExecution).not.toHaveBeenCalled();
	});
	it.each([false, true])(
		"reads terminal evidence after native loss (failed spool: %s)",
		async (failSpool) => {
			const f = nativeFixture();
			f.add();
			f.finish({ code: 0, timedOut: true, signal: 15 });
			let retained: string | undefined;
			const put = f.storage.put.getMockImplementation()!;
			f.storage.put.mockImplementation(async (key, value, options) => {
				if (failSpool && value instanceof ReadableStream)
					throw new Error("upload failed");
				if (key.endsWith("evidence.json")) {
					if (!failSpool) {
						const keys = f.storage.put.mock.calls.map(([path]) => path);
						expect(keys.slice(0, -1)).toEqual([
							expect.stringContaining("stdout"),
							expect.stringContaining("stderr"),
						]);
					}
					retained = String(value);
				}
				return put(key, value, options);
			});
			f.storage.get.mockImplementation(async (key) =>
				key.endsWith("evidence.json") && retained
					? { text: async () => retained }
					: null,
			);

			const input = { processId: "job", tailBytes: 8 };
			const first = await f.request("process/status", input);
			const terminal = {
				terminal: true,
				exitCode: 0,
				timedOut: true,
				signal: 15,
				artifactRefs: expect.arrayContaining([
					expect.stringContaining("evidence.json"),
				]),
			};
			expect(first.body.job).toMatchObject({
				...terminal,
				stdoutTruncated: true,
				evidence: { eventType: "workstation.process.timed_out", signal: 15 },
			});
			expect(f.handle.output).not.toHaveBeenCalled();

			f.associations.clear();
			const launches = f.raw.launchExecution.mock.calls.length;
			f.raw.getProcess.mockClear();
			f.raw.readExecutionAssociation.mockClear();
			const readback = await f.request("process/status", input);
			expect(readback.body.persistedEvidenceReadback).toBe(true);
			expect(readback.body.job).toMatchObject(terminal);
			expect(f.raw.launchExecution).toHaveBeenCalledTimes(launches);
			expect(f.raw.getProcess).not.toHaveBeenCalled();
			expect(f.raw.readExecutionAssociation).not.toHaveBeenCalled();
		},
	);
	it("settles the delayed peer upload before returning a spool failure", async () => {
		const f = nativeFixture();
		f.add();
		f.finish();
		const delayed = Promise.withResolvers<void>();
		const peerStarted = Promise.withResolvers<void>();
		f.storage.put.mockImplementation(async (key, value) => {
			if (key.includes("stdout")) throw new Error("stdout upload failed");
			if (key.includes("stderr")) {
				peerStarted.resolve();
				await delayed.promise;
				await new Response(value as ReadableStream).arrayBuffer();
				throw new Error("stderr upload failed later");
			}
			return { etag: "unexpected" };
		});
		let settled = false;
		const pending = f
			.request("process/status", { processId: "job" })
			.then((value) => {
				settled = true;
				return value;
			});
		await peerStarted.promise;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(settled).toBe(false);
		delayed.resolve();
		const result = await pending;
		expect(result.body.job.artifactWriteStatus).toMatchObject({
			status: "failed",
			error: "stdout upload failed",
		});
		expect(result.body.job.artifactRefs).toEqual([]);
		expect(
			f.storage.put.mock.calls.some(([key]) => key.includes("evidence")),
		).toBe(true);
	});
	it.each([
		["completed", false],
		["observation expired", true],
	] as const)("waits without killing when %s", async (_label, expired) => {
		const f = nativeFixture();
		f.add();
		if (expired)
			f.handle.waitForExit.mockRejectedValue(new Error("observation timeout"));
		const r = await f.request("process/wait", {
			processId: "job",
			timeoutMs: 50,
		});
		expect(f.handle.waitForExit).toHaveBeenCalledWith({ timeout: 50 });
		expect(f.handle.kill).not.toHaveBeenCalled();
		if (!expired) expect(r.body.terminal).toBe(true);
		else
			expect(r.body.job).toMatchObject({
				terminal: false,
				running: false,
				observation: "unavailable",
			});
	});
	it("rejects a mismatched lease before returning process output", async () => {
		const f = nativeFixture();
		f.add("job", {
			leaseId: "owner-lease",
			workstationId: "owner-workstation",
		});
		const r = await f.request("process/status", {
			processId: "job",
			leaseId: "other",
		});
		expect(r.status).toBe(403);
		expect(r.body.job).toBeUndefined();
	});
	it("does not redispatch a retained terminal or unknown process id", async () => {
		for (const stale of [false, true]) {
			const f = nativeFixture();
			f.add();
			f.finish();
			if (stale) f.raw.getProcess.mockRejectedValue(new Error("stale"));
			const r = await f.request("process/start", {
				processId: "job",
				command: "touch dangerous",
			});
			if (!stale) expect(r.body.alreadyDispatched).toBe(true);
			expect(
				f.raw.launchExecution.mock.calls.some(
					([request]) => request.executionId === "job",
				),
			).toBe(false);
		}
	});
	it("does not replay a failed foreground dispatch", async () => {
		const f = nativeFixture();
		f.raw.launchExecution.mockRejectedValue(
			new Error("connection lost after dispatch"),
		);
		const r = await f.request("exec", { command: "touch dangerous" });
		expect(r.body.ok).toBe(false);
		expect(f.raw.launchExecution).toHaveBeenCalledOnce();
		expect(f.raw.destroy).not.toHaveBeenCalled();
	});
	it("does not claim cancellation when native kill observation fails", async () => {
		const f = nativeFixture();
		f.add();
		f.handle.waitForExit.mockRejectedValue(new Error("stale handle"));
		const r = await f.request("process/cancel", { processId: "job" });
		expect(r.body.canceled).toBe(false);
	});
});

it("sets commit provenance in the shell and clears inherited values for unbound or partial work", () => {
	const command = `printf '%s\n%s\n' "$TEDIX_COMMIT_WORK_ITEM" "$TEDIX_COMMIT_AGENT_SESSION"`;
	const env = {
		...process.env,
		TEDIX_COMMIT_WORK_ITEM: "stale-item",
		TEDIX_COMMIT_AGENT_SESSION: "kernel:stale",
	};
	for (const [workItemId, kernelRunId, expected] of [
		[
			"5eed0016-0000-4000-8000-000000000016",
			"child-a",
			"5eed0016-0000-4000-8000-000000000016\nkernel:child-a\n",
		],
		[null, "unbound", "\n\n"],
		["partial", null, "partial\n\n"],
	] as const) {
		expect(
			execFileSync(
				"bash",
				[
					"-c",
					withWorkstationCommitProvenance(command, { workItemId, kernelRunId }),
				],
				{ env, encoding: "utf8" },
			),
		).toBe(expected);
	}
});

// These are real generated shell commands, not mocked timeout results. Run this
// suite on Linux (GNU timeout/setsid); a platform skip is not release evidence.
describe("dependency preparation identity in a real shell", () => {
	it("reuses only matching preparations and never publishes failed or changed installs", () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-dependency-identity-"));
		const bin = join(dir, "bin");
		const marker = join(dir, "node_modules/.tedix-dependency-fingerprint");
		const lockfileHash = () =>
			createHash("sha256")
				.update(readFileSync(join(dir, "bun.lock")))
				.digest("hex");
		const localize = (command: string) =>
			command.replaceAll("/home/tedi/workstation", join(dir, "workstation"));
		mkdirSync(bin);
		writeFileSync(
			join(bin, "bun"),
			`#!/bin/bash
if [ "$1" = --version ]; then printf '%s\\n' "\${TEST_BUN_VERSION:-1.4.5}"; exit 0; fi
if [ -f node_modules/.tedix-dependency-fingerprint ]; then echo 'stale marker survived' >&2; exit 81; fi
printf '%s|%s\\n' "$*" "$BUN_INSTALL_CACHE_DIR" >> installs.log
if [ "\${TEST_INSTALL_FAIL:-}" = 1 ]; then exit 1; fi
mkdir -p node_modules
printf 'installed\\n' > node_modules/retained
if [ "\${TEST_CHANGE_LOCKFILE:-}" = 1 ]; then printf 'changed during install' > bun.lock; fi
`,
			{ mode: 0o755 },
		);
		writeFileSync(join(bin, "timeout"), '#!/bin/bash\nshift\nexec "$@"\n', {
			mode: 0o755,
		});
		const nativeNode = execFileSync(
			"bun",
			["-e", "process.stdout.write(process.execPath)"],
			{ encoding: "utf8" },
		).trim();
		writeFileSync(
			join(bin, "node"),
			`#!/bin/bash
export TEST_NODE_SCRIPT="$2"
exec ${JSON.stringify(nativeNode)} -e 'globalThis.require = (await import("node:module")).createRequire(import.meta.url); for (const [key, env] of [["platform", "TEST_PLATFORM"], ["arch", "TEST_ARCH"], ["version", "TEST_NODE_VERSION"]]) { if (process.env[env]) Object.defineProperty(process, key, { value: process.env[env] }); } eval(process.env.TEST_NODE_SCRIPT);' "\${@:3}"
`,
			{ mode: 0o755 },
		);
		const run = (command: string, extra: Record<string, string> = {}) =>
			spawnSync("bash", ["-c", localize(command)], {
				cwd: dir,
				encoding: "utf8",
				env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...extra },
			});
		const probe = (
			extra: Record<string, string> = {},
			command = bootstrapProbeCommand("identity-test"),
		) => {
			const result = run(command, extra);
			expect(result.status, result.stderr).toBe(0);
			return result.stdout;
		};
		const install = (extra: Record<string, string> = {}) =>
			run(verifiedInstallCommandForLockfile("bun.lock", lockfileHash()), extra);
		try {
			writeFileSync(join(dir, "package.json"), "{}");
			writeFileSync(join(dir, "bun.lock"), "initial lockfile");
			mkdirSync(join(dir, "node_modules"));
			writeFileSync(
				join(dir, "node_modules/.tedix-lockfile-hash"),
				lockfileHash(),
			);
			expect(probe()).toContain("depsReady=0");
			const first = install();
			expect(first.status, first.stderr).toBe(0);
			expect(probe()).toContain("depsReady=1");
			const identity = readFileSync(marker, "utf8");
			const installed = readFileSync(join(dir, "installs.log"), "utf8");
			writeFileSync(
				join(dir, "node_modules/retained"),
				"preserve warm dependencies",
			);
			const warm = install();
			expect(warm.status, warm.stderr).toBe(0);
			expect(readFileSync(join(dir, "installs.log"), "utf8")).toBe(installed);
			expect(readFileSync(join(dir, "node_modules/retained"), "utf8")).toBe(
				"preserve warm dependencies",
			);
			for (const extra of [
				{ TEST_BUN_VERSION: "9.9.9" },
				{ TEST_PLATFORM: "another-platform" },
				{ TEST_ARCH: "another-architecture" },
				{ TEST_NODE_VERSION: "v99.0.0" },
			] as Array<Record<string, string>>) {
				expect(probe(extra)).toContain("depsReady=0");
			}
			expect(
				probe(
					{},
					bootstrapProbeCommand("identity-test").replaceAll(
						"!@tedix/cms-runtime",
						"!@tedix/changed-filter",
					),
				),
			).toContain("depsReady=0");
			expect(readFileSync(marker, "utf8")).toBe(identity);
			writeFileSync(join(dir, "bun.lock"), "new lockfile");
			expect(probe()).toContain("depsReady=0");
			expect(install({ TEST_INSTALL_FAIL: "1" }).status).not.toBe(0);
			expect(existsSync(marker)).toBe(false);
			expect(probe()).toContain("depsReady=0");
			expect(install({ TEST_CHANGE_LOCKFILE: "1" }).status).not.toBe(0);
			expect(existsSync(marker)).toBe(false);
			const recovered = install();
			expect(recovered.status, recovered.stderr).toBe(0);
			expect(probe()).toContain("depsReady=1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 20_000);
});

function createCodingLeaseBundleFixture() {
	const lease = createWorkstationLease({
		organizationId: "org_tedix",
		profileId: "general",
		seats: [
			{
				permissionScopes: [],
				role: "lead",
				slug: "cto",
				tediId: "tedi-1",
			},
		],
		status: "active",
	});
	lease.id = "test-lease";
	lease.workstationId = "test-computer";
	return {
		workstation: {
			id: lease.workstationId,
			profileId: "general",
			organizationId: "org_tedix",
			status: "ready",
			seats: [],
			capabilities: [],
			adapters: [],
			artifactRefs: [],
			metadata: {},
		},
		workstationLease: {
			...lease,
			sessions: [
				{
					adapter: "sandbox-workstation",
					artifactRefs: [],
					endedAt: null,
					externalId: null,
					id: `${lease.workstationId}_shell`,
					kind: "shell",
					leaseId: lease.id,
					metadata: {},
					organizationId: "org_tedix",
					participantId: null,
					sessionKey: "tedi-1",
					startedAt: lease.createdAt,
					status: "ready",
				},
			],
		},
	};
}

function createSharedCodingLeaseBundleFixture() {
	const bundle = createCodingLeaseBundleFixture();
	bundle.workstation.id = "workstation-shared";
	const lease = bundle.workstationLease;
	lease.id = "lease-shared";
	lease.workstationId = bundle.workstation.id;
	lease.sessions = [];
	Object.assign(lease.participants[0]!, {
		id: "participant-cto",
		leaseId: lease.id,
		status: "active",
	});
	return bundle;
}

function createTestApp(
	tediConfigOverrides: Partial<AppEnv["Variables"]["tediConfig"]> = {},
) {
	const f = nativeFixture(tediConfigOverrides);
	f.env.DB = {} as D1Database;
	return f;
}

describe("workstation files route", () => {
	it("returns 400 for an unsupported operation without launching it", async () => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		expect(
			await f.request("files", {
				leaseId: bundle.workstationLease.id,
				operation: "unsupported",
			}),
		).toEqual({
			status: 400,
			body: { ok: false, error: "Invalid file operation" },
		});
		expect(f.raw.launchExecution).not.toHaveBeenCalled();
	});

	it("returns 502 with the dispatch receipt when sandbox exec fails", async () => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		f.raw.exec.mockRejectedValueOnce(new Error("sandbox offline"));
		const response = await f.request("files", {
			leaseId: bundle.workstationLease.id,
			operation: "read_file",
		});
		expect(response.status).toBe(502);
		expect(response.body).toEqual({
			ok: false,
			error: expect.any(String),
			executionId: expect.stringMatching(/^checkout-/),
			observation: "unavailable",
		});
	});
});

describe("shell Computer theme publication", () => {
	it("passes the admitted Artifacts remote to the native process push guard", async () => {
		const host = `${"a".repeat(32)}.artifacts.cloudflare.net`;
		const path = "/git/tedix-prod/cms-theme-tedix-landing.git";
		const bundle = createCodingLeaseBundleFixture();
		bundle.workstation.metadata = { preparation: "shell" };
		Object.assign(bundle.workstationLease, {
			attemptId: "attempt-1",
			workItemId: "work-1",
		});
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		processMocks.readRepoSyncStatus.mockResolvedValue({
			configured: false,
			status: "not_configured",
		});
		const f = createTestApp({
			workstationEgress: { artifactsRepository: { host, path } },
		});
		const response = await f.request("process/start", {
			command: "git push origin cmo/blog-landing-kumo-v22",
			leaseId: bundle.workstationLease.id,
			processId: "theme-push",
		});
		expect(response.status).toBe(200);
		const launched = JSON.stringify(f.raw.launchExecution.mock.calls);
		const scripts = [...launched.matchAll(/[A-Za-z0-9+/]{100,}={0,2}/g)].map(
			([encoded]) => Buffer.from(encoded, "base64").toString("utf8"),
		);
		expect(scripts.some((s) => s.includes(`https://${host}${path}`))).toBe(
			true,
		);
	});
});

describe("repository inspection authority capture", () => {
	it("binds the fresh provisioning baseline once and does not trust marker replay", async () => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		Object.assign(bundle.workstationLease, {
			attemptId: "attempt-1",
			bodyGenerationId: "generation-1",
			bodyInstanceName: "body-1",
			orgId: "org_tedix",
			status: "provisioning",
			workItemId: "work-1",
		});
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		authorityMocks.getWorkstationLeaseRowBundle.mockResolvedValue(bundle);
		const repo = {
			configured: true,
			status: "updated",
			branch: "main",
			workdir,
			repoUrl: "https://github.com/tedix/tedix.git",
		};
		const preflight = {
			at: "2026-09-20T00:00:00Z",
			branch: "main",
			outcome: "clean",
			startSha: "a".repeat(40),
			turnKey: "attempt-1",
			workdir,
		};
		const input = {
			attemptId: "attempt-1",
			leaseId: "test-lease",
			workItemId: "work-1",
		};
		processMocks.readRepoSyncStatus.mockResolvedValue(repo);
		processMocks.ensureCleanRepoTreeForTurn.mockResolvedValue({
			...preflight,
			authoritySource: "fresh_preparation",
		});
		const first = await f.request("wake", input);
		expect(first.status).toBe(200);
		expect(
			authorityMocks.bindWorkstationLeaseRepositoryAuthority,
		).toHaveBeenCalledWith(
			fakeDb,
			expect.objectContaining({
				attemptId: "attempt-1",
				generationId: "generation-1",
				leaseId: "test-lease",
				preparedStartSha: "a".repeat(40),
				repositoryPath: "tedix/tedix",
				workItemId: "work-1",
			}),
		);

		authorityMocks.bindWorkstationLeaseRepositoryAuthority.mockClear();
		const changed = { ...preflight, startSha: "b".repeat(40) };
		processMocks.ensureCleanRepoTreeForTurn.mockResolvedValue(changed);
		processMocks.readRepoSyncStatus.mockResolvedValue({
			...repo,
			treePreflight: { ...changed, authoritySource: "fresh_preparation" },
		});
		await f.request("wake", input);
		expect(
			authorityMocks.bindWorkstationLeaseRepositoryAuthority,
		).not.toHaveBeenCalled();
	});
});
describe("unprepared checkout safety probe", () => {
	function expectProbe(command: string, safe: boolean) {
		const result = spawnSync("bash", ["-c", command], { encoding: "utf8" });
		expect(result.status, result.stderr).toBe(safe ? 0 : 1);
		if (safe) expect(result.stdout.trim()).toBe("no-checkpoint-needed");
	}

	it.each(
		"absent empty nonempty symlink symlink-parent file relative dot dotdot".split(
			" ",
		),
	)("classifies %s without following symlinks", (state) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "empty-checkout-")));
		const target = join(root, "repo");
		try {
			if (state === "file") writeFileSync(target, "data");
			else if (!["absent", "relative", "dot", "dotdot"].includes(state))
				mkdirSync(target);
			if (state === "nonempty") writeFileSync(join(target, ".hidden"), "keep");
			let probe = target;
			if (state === "symlink" || state === "symlink-parent") {
				symlinkSync(target, join(root, "link"));
				probe = join(
					root,
					"link",
					...(state === "symlink-parent" ? ["missing"] : []),
				);
			}
			if (state === "relative") probe = "relative/missing";
			if (state === "dot") probe = root + "/./missing";
			if (state === "dotdot") probe = root + "/../missing";
			expectProbe(
				unpreparedCheckoutProbeCommand(probe),
				state === "absent" || state === "empty",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	it.each([
		..."absent empty nonempty wrong-target missing-alias real-alias".split(" "),
		..."canonical-symlink descendant-symlink alias-parent-symlink".split(" "),
	])("allows only the exact image root alias: %s", (state) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "image-alias-")));
		const alias = join(root, "home", "tedi", "workstation"),
			canonical = join(root, "workspace");
		try {
			mkdirSync(join(root, "home", "tedi"), { recursive: true });
			mkdirSync(canonical);
			if (state === "alias-parent-symlink") {
				rmSync(join(root, "home", "tedi"), { recursive: true });
				mkdirSync(join(root, "other"));
				symlinkSync(join(root, "other"), join(root, "home", "tedi"));
			}
			if (state === "real-alias") mkdirSync(alias);
			else if (state !== "missing-alias")
				symlinkSync(state === "wrong-target" ? root : canonical, alias);
			if (state === "canonical-symlink") {
				rmSync(canonical, { recursive: true });
				symlinkSync(root, canonical);
			} else if (state !== "absent") {
				mkdirSync(join(canonical, "repo"));
				if (state === "nonempty")
					writeFileSync(join(canonical, "repo", ".keep"), "data");
			}
			if (state === "descendant-symlink") {
				rmSync(join(canonical, "repo"), { recursive: true });
				symlinkSync(join(root, "missing"), join(canonical, "repo"));
			}
			const command = unpreparedCheckoutProbeCommand(
				"/home/tedi/workstation/repo",
			)
				.replaceAll("/home/tedi/workstation", alias)
				.replaceAll("/workspace", canonical);
			expectProbe(command, state === "absent" || state === "empty");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("workstation release route", () => {
	const preserveRepo = { leaseId: "test-lease", preserveChanges: true };
	const startSha = "a".repeat(40);
	const releaseReceipt = (
		bundle: ReturnType<typeof createCodingLeaseBundleFixture>,
	) => ({ ok: true, alreadyReleased: false, bundle });

	function preparedRelease() {
		const f = createTestApp();
		const bundle = releaseBundle();
		bundle.workstationLease.metadata = {
			repoSync: { workdir, treePreflight: { startSha, turnKey: "turn" } },
		};
		f.raw.exec.mockImplementation(async (argv) => ({
			...f.handle,
			output: vi.fn(async () => {
				expect(argv.join(" ")).toContain("checkout.closing");
				return {
					...completeOutput,
					stdout: startSha + "\n\n" + btoa("dirty patch") + "\n",
				};
			}),
		}));
		return { ...f, bundle };
	}

	function expectRetained(f?: ReturnType<typeof createTestApp>) {
		expect(dbMocks.releaseWorkstationLease).not.toHaveBeenCalled();
		expect(destroySandboxWithTimeout).not.toHaveBeenCalled();
		for (const [path] of f?.raw.writeFile.mock.calls ?? [])
			expect(path).toMatch(/^\/tmp\/tedix-checkout-/);
	}
	function releaseBundle() {
		const bundle = createCodingLeaseBundleFixture();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		return bundle;
	}
	it("hides a foreign lease without touching its checkout", async () => {
		const f = createTestApp();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(null);
		const missing = await f.request("release", { leaseId: "missing-lease" });
		const bundle = releaseBundle();
		bundle.workstationLease.organizationId = "foreign-org";
		bundle.workstationLease.attemptId = "foreign-attempt";
		const foreign = await f.request("release", { leaseId: "test-lease" });

		expect(missing).toEqual({
			status: 404,
			body: { ok: false, error: "workstation lease not found" },
		});
		expect(foreign).toEqual(missing);
		expect(f.raw.exec).not.toHaveBeenCalled();
		expectRetained(f);
	});

	it("releases a blocked repository-mode lease that never had a checkout", async () => {
		const f = createTestApp();
		const bundle = releaseBundle();
		bundle.workstationLease.status = "blocked";
		bundle.workstationLease.metadata = {
			repoSync: { configured: false, status: "not_configured" },
		};
		dbMocks.releaseWorkstationLease.mockImplementation(async () => {
			bundle.workstationLease.status = "released";
			return releaseReceipt(bundle);
		});

		const result = await f.request("release", preserveRepo);
		expect(result.body).toMatchObject({
			ok: true,
			workstationLease: { status: "released" },
		});
		expect(dbMocks.releaseWorkstationLease).toHaveBeenCalledOnce();
		expect(f.storage.put).not.toHaveBeenCalled();
	});
	it.each([
		undefined,
		42,
		"/tmp/other",
		"relative/repo",
		"/home/tedi/workstation/../other",
		"/home/tedi/workstation/repo\0",
	])(
		"refuses missing or invalid recorded repository path: %s",
		async (recorded) => {
			const f = createTestApp();
			const bundle = releaseBundle();
			bundle.workstationLease.metadata = {
				repoSync: { workdir: recorded },
			} as any;
			const result = await f.request("release", {
				...preserveRepo,
				cwd: workdir,
			});
			expect(result.status).toBe(400);
			expect(f.raw.exec).not.toHaveBeenCalled();
			expect(f.raw.writeFile).not.toHaveBeenCalled();
			expectRetained();
		},
	);
	it.each([
		..."empty nonempty unknown read-error truncated timeout".split(" "),
		..."signal wrong-path authority-changed lock-lost".split(" "),
	])("retains unprepared checkout unless safely empty: %s", async (state) => {
		const f = createTestApp();
		const bundle = releaseBundle();
		bundle.workstationLease.metadata = { repoSync: { workdir } };
		let probed = false;
		f.raw.exec.mockImplementation(async (argv) => {
			if (argv.join(" ").includes("TEDIX_CHECKOUT_LOCK_ACQUIRED"))
				return f.handle;
			probed = true;
			expect(argv.join(" ")).toContain(workdir);
			expect(argv.join(" ")).not.toContain(workdir + "/other");
			if (state === "read-error") throw new Error("read failure");
			if (state === "authority-changed")
				dbMocks.getWorkstationLeaseBundle.mockResolvedValue({
					...bundle,
					workstationLease: {
						...bundle.workstationLease,
						workItemId: "changed",
					},
				});
			if (state === "lock-lost")
				f.handle.status.mockRejectedValue(new Error("stale"));
			return {
				...f.handle,
				output: vi.fn(async () => ({
					...completeOutput,
					stdout: state === "unknown" ? "" : "no-checkpoint-needed\n",
					exitCode: state === "nonempty" ? 1 : 0,
					timedOut: state === "timeout",
					truncated: state === "truncated",
					...(state === "signal" ? { signal: 15 } : {}),
				})),
			};
		});
		dbMocks.releaseWorkstationLease.mockImplementation(async () => {
			expect(probed).toBe(true);
			expect(
				f.raw.exec.mock.calls.some(([argv]) =>
					argv.join(" ").includes("checkout.closing"),
				),
			).toBe(true);
			return releaseReceipt(bundle);
		});
		const result = await f.request("release", {
			...preserveRepo,
			cwd: state === "wrong-path" ? workdir + "/other" : workdir,
		});
		const safe = ["empty", "wrong-path"].includes(state);
		expect(result.body.ok).toBe(safe);
		expect(f.storage.put).not.toHaveBeenCalled();
		if (!safe) expectRetained(f);
	});

	it("fences closing through checkpoint publication and retries timed-out cleanup", async () => {
		const f = preparedRelease();
		const pending = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();

		f.storage.put.mockImplementation(async () => {
			started.resolve();
			await pending.promise;
			return { etag: "etag" };
		});
		dbMocks.releaseWorkstationLease.mockImplementationOnce(async () => {
			f.bundle.workstationLease.status = "released";
			return releaseReceipt(f.bundle);
		});
		destroySandboxWithTimeout.mockResolvedValueOnce({
			completed: false,
			timedOut: true,
		});

		const release = f.request("release", preserveRepo);
		await started.promise;
		expect(dbMocks.releaseWorkstationLease).not.toHaveBeenCalled();
		expect(destroySandboxWithTimeout).not.toHaveBeenCalled();
		pending.resolve();

		expect((await release).body).toMatchObject({
			ok: false,
			adapterCleanup: { status: "timed_out" },
		});
		expect(dbMocks.releaseWorkstationLease).toHaveBeenCalledWith(
			f.env.API_SERVICE,
			fakeDb,
			preserveRepo.leaseId,
			expect.objectContaining({ expectedOrganizationId: "org_tedix" }),
		);
		expect(f.raw.snapshotForResume).toHaveBeenCalledBefore(
			destroySandboxWithTimeout,
		);
		expect(f.raw.deleteFile).not.toHaveBeenCalled();
		expect(f.handle.kill).not.toHaveBeenCalled();

		f.raw.exec.mockClear();
		f.raw.launchExecution.mockClear();
		expect((await f.request("release", preserveRepo)).body).toMatchObject({
			ok: true,
			alreadyReleased: true,
			adapterCleanup: { status: "destroyed" },
		});
		expect(f.raw.exec).not.toHaveBeenCalled();
		expect(f.raw.launchExecution).not.toHaveBeenCalled();
		expect(dbMocks.releaseWorkstationLease).toHaveBeenCalledOnce();
		expect(destroySandboxWithTimeout).toHaveBeenCalledTimes(2);
	});
	it("continues durable release cleanup when native snapshot creation fails", async () => {
		const f = createTestApp();
		dbMocks.releaseWorkstationLease.mockResolvedValue(
			releaseReceipt(releaseBundle()),
		);
		f.raw.snapshotForResume.mockRejectedValue(
			new Error("provider snapshot unavailable"),
		);
		const result = await f.request("release", {
			leaseId: "test-lease",
			preserveChanges: false,
		});
		expect(result.body).toMatchObject({
			ok: true,
			nativeSnapshot: { status: "failed" },
			adapterCleanup: { status: "destroyed" },
		});
		expect(destroySandboxWithTimeout).toHaveBeenCalledOnce();
	});
	it("retains the closing body for exact release retry when R2 publication fails", async () => {
		const f = preparedRelease();
		f.storage.put.mockRejectedValue(new Error("R2 unavailable"));
		const result = await f.request("release", preserveRepo);
		expect(result.body).toMatchObject({
			ok: false,
			checkpoint: { status: "failed" },
		});
		expectRetained(f);
		expect(f.handle.kill).not.toHaveBeenCalled();
	});
	it("rechecks lease authority after native lock acquisition before publishing the gate", async () => {
		const f = createTestApp();
		const bundle = releaseBundle();
		f.raw.pathExists.mockImplementation(async () => {
			dbMocks.getWorkstationLeaseBundle.mockResolvedValue({
				...bundle,
				workstationLease: { ...bundle.workstationLease, status: "released" },
			});
			return { pathExists: true };
		});
		expect(
			(await f.request("release", { leaseId: "test-lease" })).body,
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("authority changed"),
		});
		expect(f.raw.renamePath).not.toHaveBeenCalled();
		expect(dbMocks.releaseWorkstationLease).not.toHaveBeenCalled();
	});

	it("refuses lease closure when the closing marker write is unsuccessful", async () => {
		const f = createTestApp();
		releaseBundle();
		f.raw.writeFile.mockRejectedValue(new Error("marker write failed"));
		expect(
			(await f.request("release", { leaseId: "test-lease" })).body,
		).toMatchObject({ ok: false });
		expectRetained();
	});
});

describe("reviewer operation authority", () => {
	it.each([
		["exec", "git push origin main", "branch_push"],
		["process/start", "bun install", "package_install"],
		["process/start", "bun add zod", "package_install"],
		["process/start", "bun remove zod", "package_install"],
		["process/start", "npm add zod", "package_install"],
		["process/start", "npm remove zod", "package_install"],
		["process/start", "npm uninstall zod", "package_install"],
		["process/start", "pnpm add zod", "package_install"],
		["process/start", "pnpm remove zod", "package_install"],
		["process/start", "yarn remove zod", "package_install"],
		["process/start", "corepack pnpm add zod", "package_install"],
		["process/start", "pnpm --filter @tedix/api add zod", "package_install"],
		["process/start", "pnpm -F @tedix/api add zod", "package_install"],
		["process/start", "npm -w apps/api install zod", "package_install"],
	])(
		"requires approval on %s for %s",
		async (route, command, operationLock) => {
			const shared = createSharedCodingLeaseBundleFixture();
			const participant = shared.workstationLease.participants[0]!;
			participant.id = "participant-reviewer";
			participant.role = "reviewer";
			dbMocks.getWorkstationLeaseBundle.mockResolvedValue(shared);

			const f = createTestApp();
			const result = await f.request(route, {
				command,
				leaseId: shared.workstationLease.id,
				processId: "reviewer-mutation",
			});
			expect(result.status).toBe(403);
			expect(f.raw.exec).not.toHaveBeenCalled();
			expect(f.raw.launchExecution).not.toHaveBeenCalled();
			expect(result.body).toMatchObject({
				approvalRequired: true,
				operationLock,
				requestingParticipantId: participant.id,
			});
		},
	);
});

describe("workstation request classification", () => {
	it("requires the canonical path, marker, and POST before bypassing normal routing", () => {
		const headers = new Headers({ [WORKSTATION_HEADER]: "true" });
		const path = "/api/admin/workstation/join";
		expect(isWorkstationRequest("POST", path, headers)).toBe(true);
		expect(isWorkstationRequest("POST", "/api/workstation/join", headers)).toBe(
			false,
		);
		expect(isWorkstationRequest("GET", path, headers)).toBe(false);
		expect(isWorkstationRequest("POST", path, new Headers())).toBe(false);
	});
});

describe("workstation provision route", () => {
	it("returns a retryable 503 when provisioning throws before persistence", async () => {
		const storeReady = vi.spyOn(coreStore, "coreStoreReady");
		storeReady.mockImplementationOnce(() => {
			throw new Error("unexpected binding failure");
		});
		try {
			expect(await createTestApp().request("provision", {})).toMatchObject({
				status: 503,
				body: {
					accepted: false,
					ok: false,
					error: "workstation provisioning is unavailable",
					code: "workstation_provisioning_unavailable",
					retryable: true,
				},
			});
		} finally {
			storeReady.mockRestore();
		}
	});

	it("returns a retryable 503 when the lease cannot be persisted", async () => {
		dbMocks.upsertWorkstationLeaseBundle.mockRejectedValueOnce(
			new Error("store unavailable"),
		);
		expect(await createTestApp().request("provision", {})).toMatchObject({
			status: 503,
			body: {
				accepted: false,
				ok: false,
				code: "workstation_provisioning_unavailable",
				retryable: true,
				workstationPersistence: { status: "failed" },
			},
		});
	});
});

describe("workstation join route", () => {
	const leaseId = "test-lease";
	const seats = [{ tediId: "tedi-devops", role: "specialist" }];

	it("returns a retryable 503 when persistence is unbound", async () => {
		expect(
			await nativeFixture().request("join", { leaseId, seats }),
		).toMatchObject({
			status: 503,
			body: {
				ok: false,
				leaseId,
				code: "workstation_persistence_unavailable",
				retryable: true,
				workstationPersistence: { status: "skipped" },
			},
		});
		expect(dbMocks.joinWorkstationLease).not.toHaveBeenCalled();
	});

	it("scopes the seat mutation to the authenticated caller and sanitizes seats", async () => {
		const bundle = createCodingLeaseBundleFixture();
		dbMocks.joinWorkstationLease.mockResolvedValue({
			ok: true,
			added: ["tedi-devops"],
			bundle,
		});
		const f = createTestApp();
		const result = await f.request("join", {
			leaseId,
			seats: [
				...seats,
				{ tediId: "tedi-qa", role: "not-a-role" },
				{ notATediId: true },
			],
		});
		expect(result.status).toBe(200);
		expect(dbMocks.joinWorkstationLease).toHaveBeenCalledWith(
			f.env.API_SERVICE,
			fakeDb,
			leaseId,
			[
				expect.objectContaining(seats[0]),
				expect.objectContaining({ tediId: "tedi-qa", role: undefined }),
			],
			expect.objectContaining({
				expectedOrganizationId: "org_tedix",
				expectedProfileId: "general",
				joinContext: expect.objectContaining({ joinedByTediId: "tedi-1" }),
			}),
		);
	});

	it.each([
		["not_lease_lead", 403],
		["profile_mismatch", 400],
	])("refuses a join with %s", async (reason, status) => {
		dbMocks.joinWorkstationLease.mockResolvedValue({
			ok: false,
			leaseId,
			reason,
		});
		const result = await createTestApp().request("join", { leaseId, seats });
		expect(result).toMatchObject({ status, body: { ok: false, reason } });
	});

	it("hides a foreign lease if the join lookup refuses it", async () => {
		const f = createTestApp();
		dbMocks.joinWorkstationLease.mockResolvedValueOnce({
			ok: false,
			reason: "lease_not_found",
			leaseId: "missing-lease",
		});
		const missing = await f.request("join", {
			leaseId: "missing-lease",
			seats,
		});
		dbMocks.joinWorkstationLease.mockResolvedValueOnce({
			ok: false,
			reason: "organization_mismatch",
			leaseId,
			expectedOrganizationId: "org_tedix",
			actualOrganizationId: "foreign-org",
		});
		const foreign = await f.request("join", { leaseId, seats });

		expect(missing).toEqual({
			status: 404,
			body: { ok: false, error: "workstation lease not found" },
		});
		expect(foreign).toEqual(missing);
	});

	it("rejects a join request with no valid seats before touching the db", async () => {
		const result = await createTestApp().request("join", {
			leaseId,
			seats: [],
		});
		expect(result.status).toBe(400);
		expect(dbMocks.joinWorkstationLease).not.toHaveBeenCalled();
	});
});

describe("native durable authority and retention", () => {
	it("refuses a nonowner cancellation and allows an operator with original process attribution", async () => {
		const f = createTestApp();
		const shared = createSharedCodingLeaseBundleFixture();
		const base = shared.workstationLease.participants[0]!;
		shared.workstationLease.participants = [
			{ ...base, id: "owner", role: "specialist", tediId: "other" },
			{ ...base, id: "reviewer", role: "reviewer", tediId: "tedi-1" },
		];
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(shared);
		f.add("job", {
			participantId: "owner",
			participantTediId: "other",
			leaseId: "lease-shared",
			workstationId: "workstation-shared",
			sessionId: "owner-session",
			sessionKind: "shell",
		});
		const input = {
			processId: "job",
			leaseId: "lease-shared",
			participantId: "reviewer",
		};
		const denied = await f.request("process/cancel", input);
		expect(denied.status).toBe(403);
		expect(f.handle.kill).not.toHaveBeenCalled();
		shared.workstationLease.participants[1]!.role = "operator";
		const allowed = await f.request("process/cancel", input);
		expect(allowed.body.canceled).toBe(true);
		expect(allowed.body.job.evidence.participantId).toBe("owner");
	});
});

const installId = "bootstrap-install";
function dependencyReadiness(ready: boolean, processId = "") {
	return [
		"packageJson=1",
		"nodeModules=1",
		"lockfile=bun.lock",
		"lockfileHash=" + "a".repeat(64),
		"depsReady=" + Number(ready),
		"installProcessId=" + processId,
		"",
	].join("\n");
}
const launchedInstall = (f: ReturnType<typeof nativeFixture>) =>
	f.raw.launchExecution.mock.calls.some(([r]) =>
		r.metadata?.command.includes("bun install"),
	);
describe("bootstrap install retention", () => {
	it.each([
		{ source: "no hash", hash: "" },
		{ source: "a package.json hash", hash: "a".repeat(64) },
	])(
		"offers a manual install without a lockfile when the probe returns $source",
		async ({ hash }) => {
			const f = nativeFixture();
			f.setReadiness(
				`packageJson=1\nnodeModules=0\nlockfile=\nlockfileHash=${hash}\ndepsReady=0\n`,
			);

			const result = await f.request("wake", {});

			expect(result.body.bootstrap).toMatchObject({
				installStatus: "missing",
				nextAction: "start_install_process",
				nextCommand: installCommandForLockfile(null),
				lastBootstrapError:
					"No lockfile; commit one to enable automatic install",
			});
			expect(launchedInstall(f)).toBe(false);
		},
	);

	it.each([
		["running", false],
		["timed_out", true],
	] as const)(
		"does not relaunch a %s native install",
		async (status, timedOut) => {
			const f = nativeFixture();
			f.add(installId);
			f.setReadiness(dependencyReadiness(false, installId));
			if (timedOut) f.finish({ code: 0, timedOut: true });
			const result = await f.request("wake", {});
			expect(result.body.bootstrap.installStatus).toBe(status);
			expect(launchedInstall(f)).toBe(false);
		},
	);

	it.each([
		{ name: "success", exitCode: 0, status: "ready", ready: true },
		{ name: "nonzero exit", exitCode: 1, status: "failed" },
		{ name: "timeout", exitCode: 124, timedOut: true, status: "timed_out" },
		{
			name: "native error",
			exitCode: null,
			error: "native install failed",
			status: "failed",
		},
		{ name: "unknown observation", status: "running" },
	])("checks a matching marker against retained $name", async (row) => {
		const f = nativeFixture();
		f.setReadiness(dependencyReadiness(true, installId));
		f.associations.set(
			installId,
			row.exitCode === undefined
				? {
						state: "unknown",
						executionId: installId,
						observation: "unavailable",
					}
				: {
						state: "terminal",
						executionId: installId,
						nativeId: "expired-native",
						startedAt: "2026-09-20T00:00:00Z",
						endedAt: "2026-09-20T00:00:01Z",
						exitCode: row.exitCode,
						timedOut: row.timedOut ?? false,
						error: row.error,
					},
		);
		const result = await f.request("wake", {});
		expect(result.body.bootstrap).toMatchObject({
			depsReady: row.ready ?? false,
			installStatus: row.status,
			...(row.ready
				? { nextAction: null }
				: row.exitCode === undefined
					? { nextAction: "wait_for_install_process" }
					: {}),
		});
		expect(f.raw.getProcess).not.toHaveBeenCalledWith("expired-native");
		expect(launchedInstall(f)).toBe(false);
	});

	it("requires matching dependency readiness before a typed test job", async () => {
		const f = nativeFixture();
		f.setReadiness(dependencyReadiness(false));
		const result = await f.request("process/start", {
			processId: "test",
			kind: "tests",
			command: "run-dangerous-test",
		});
		expect(result.status).toBe(409);
		expect(f.raw.launchExecution).not.toHaveBeenCalledWith(
			expect.objectContaining({ executionId: "test" }),
		);
	});
});

it.each([
	[new CheckoutAdmissionPendingError("native-contention", "contention"), true],
	[new WorkstationDispatchUnknownError("native-unknown"), true],
	[new Error("Native prepared base does not match task authority"), false],
] as const)("classifies preflight failure %s", async (failure, pending) => {
	const f = nativeFixture();
	processMocks.ensureCleanRepoTreeForTurn.mockRejectedValue(failure);
	const response = await f.request("wake", { workItemId: "turn" });
	expect(response.body).toMatchObject({
		ok: pending,
		ready: false,
		workstation: { status: pending ? "provisioning" : "blocked" },
		repoSync: pending
			? {
					status: "syncing",
					executionId: (failure as WorkstationDispatchUnknownError).executionId,
				}
			: { status: "refused" },
	});
	expect(f.raw.destroy).not.toHaveBeenCalled();
});

describe("bootstrap and native preview policy", () => {
	const missing = `packageJson=1\nnodeModules=0\nlockfile=bun.lock\nlockfileHash=${"a".repeat(64)}\ndepsReady=0\n`;
	it("keeps only the last 2 KiB of a failed bootstrap probe's stderr", async () => {
		const f = createTestApp();
		const tail = "probe failed here";
		const stderr = `  ${"é".repeat(512 * 1024)}${tail}\n`;
		const original = f.handle.output.getMockImplementation()!;
		f.handle.output.mockImplementation(async () => {
			const output = await original();
			return output.stdout.startsWith("packageJson=")
				? { ...output, exitCode: 1, stderr }
				: output;
		});

		const result = await f.request("wake", {});
		expect(result.body.bootstrap.installStatus).toBe("unknown");
		const error = result.body.bootstrap.lastBootstrapError;
		expect(bytes(error).byteLength).toBeLessThanOrEqual(2048);
		expect(error).toMatch(/^\.\.\.\(truncated\)\né+probe failed here$/);
		expect(dbMocks.upsertWorkstationLeaseBundle).toHaveBeenCalledWith(
			fakeDb,
			expect.objectContaining({
				workstation: expect.objectContaining({
					metadata: expect.objectContaining({
						bootstrapReadiness: expect.objectContaining({
							lastBootstrapError: error,
						}),
					}),
				}),
			}),
			f.env.API_SERVICE,
		);
	});

	it("backs off a failed automatic dependency dispatch without a hot loop", async () => {
		const f = nativeFixture();
		f.setReadiness(missing);
		const original = f.raw.launchExecution.getMockImplementation()!;
		let installs = 0;
		f.raw.launchExecution.mockImplementation(async (request) => {
			if (request.metadata?.command.includes("bun install")) {
				installs++;
				throw new Error("dispatch unknown");
			}
			return original(request);
		});
		await f.request("wake", {});
		await Promise.all(bootstrapInstallInFlight.values());
		expect(installs).toBe(1);
		await f.request("wake", {});
		await Promise.all(bootstrapInstallInFlight.values());
		expect(installs).toBe(1);
	});
	it("reports port readiness failure without replaying the native server", async () => {
		const f = nativeFixture();
		f.raw.containerFetch.mockRejectedValue(new Error("not listening"));
		const result = await f.request("dev-server", {
			command: "start-server",
			waitForPortMs: 1000,
		});
		expect(result.body.portReady).toBe(false);
		expect(result.body.ok).toBe(false);
		expect(
			f.raw.launchExecution.mock.calls.filter(
				([r]) => r.metadata?.command === "start-server",
			),
		).toHaveLength(1);
	});

	it("keeps a successful dev-server start when the organization profile lookup fails", async () => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		bundle.workstationLease.bodyGenerationId = "generation-1";
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		dbMocks.getOrganizationProfile.mockRejectedValueOnce(
			new Error("organization profile unavailable"),
		);

		const response = await f.requestRaw("dev-server", {
			command: "start-server",
			leaseId: bundle.workstationLease.id,
		});

		expect(f.raw.containerFetch).toHaveBeenCalledWith(
			expect.objectContaining({ method: "HEAD" }),
			3000,
		);
		expect(dbMocks.getOrganizationProfile).toHaveBeenCalledWith(
			fakeDb,
			tediConfig.organizationId,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: true,
			portReady: true,
			preview: { browserUrl: null },
			processId: "dev-3000",
			job: { processId: "dev-3000", running: true },
		});
	});
});

function mockArtifactApi(f: ReturnType<typeof nativeFixture>) {
	const fetch = vi.fn(async (_request: Request) => Response.json({ ok: true }));
	f.env.API_SERVICE = { fetch } as unknown as Fetcher;
	return fetch;
}

function readBackEvidence(
	f: ReturnType<typeof nativeFixture>,
	evidence: unknown,
) {
	f.storage.get.mockImplementation(async (key) =>
		key.endsWith("evidence.json")
			? { text: async () => JSON.stringify(evidence) }
			: null,
	);
}

describe("terminal artifact custody", () => {
	it.each([
		{
			name: "legacy provenance",
			context: { kernelRunId: "child-run", workItemId: "work" },
		},
		{
			name: "another owner",
			context: {
				conversationId: "other:conversation",
				kernelRunId: "other-run",
				participantTediId: "other-tedi",
			},
		},
	])(
		"keeps evidence with $name private after finish and replay",
		async ({ context }) => {
			const f = nativeFixture();
			f.add("artifact-job", context);
			f.finish();
			const fetch = mockArtifactApi(f);
			const input = {
				processId: "artifact-job",
				conversationId: "forged:status",
				kernelRunId: context.kernelRunId,
			};
			const result = await f.request("process/status", input);
			expect(result.body.job.artifactRefs).toHaveLength(3);
			expect(result.body.job.artifactRowPersistence).toMatchObject({
				reason: "conversation_provenance_unavailable",
				status: "skipped",
			});
			expect(fetch).not.toHaveBeenCalled();
			readBackEvidence(f, result.body.job.evidence);
			const replay = await f.request("process/status", input);
			expect(replay.body.job.artifactRowPersistence.status).toBe("skipped");
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		["verified runtime", "tedi-1", "child-run", true],
		["wrong tedi", "other-tedi", "child-run", false],
		["cross-run", "tedi-1", "other-run", false],
	] as const)(
		"checks process conversation provenance for %s",
		async (_name, tediId, runId, verified) => {
			const f = nativeFixture();
			const processId = "artifact-job";
			const started = await f.request(
				"process/start",
				{
					command: "printf test",
					kernelRunId: "child-run",
					processId,
				},
				{
					"X-Service-Binding": "true",
					"X-Tedix-Tedi-Id": tediId,
					"X-Tedix-Workstation-Conversation-Id": "cto:home-child",
					"X-Tedix-Workstation-Run-Id": runId,
				},
			);
			expect(started.body.ok).toBe(true);
			const persisted = f.associations.get(processId)?.metadata?.context;
			expect(persisted?.conversationId).toBe(
				verified ? "cto:home-child" : null,
			);
			// Rehydrate start metadata on the fixture's terminal native process.
			f.add(processId, persisted ?? {});
			f.finish();
			const fetch = mockArtifactApi(f);
			const observed = await f.request("process/status", {
				processId,
				conversationId: "forged:status",
			});
			const records = fetch.mock.calls.map(([request]) => request);

			expect(records).toHaveLength(verified ? 3 : 0);
			expect(observed.body.job.artifactRefs).toHaveLength(3);
			if (!verified) {
				expect(observed.body.job.artifactRowPersistence).toMatchObject({
					reason: "conversation_provenance_unavailable",
					status: "skipped",
				});
				return;
			}
			for (const request of records) {
				expect(request.url).toContain("cognitiveRuntime/recordArtifact");
				expect(await request.json()).toMatchObject({
					json: {
						conversationId: "cto:home-child",
						runId: "child-run",
						tediId: "tedi-1",
					},
				});
			}
			readBackEvidence(f, observed.body.job.evidence);
			fetch.mockClear();
			const retry = await f.request("process/status", { processId });
			expect(retry.body.persistedEvidenceReadback).toBe(true);
			expect(retry.body.job.artifactRowPersistence).toMatchObject({
				reason: "evidence_already_persisted",
				status: "skipped",
			});
			expect(fetch).not.toHaveBeenCalled();
		},
	);
});

it("reuses an authorized persisted cancellation without killing again", async () => {
	const f = nativeFixture();
	f.add();
	const first = await f.request("process/cancel", { processId: "job" });
	expect(first.body.canceled).toBe(true);
	expect(first.body.job.exitCode).toBe(0);
	expect(f.handle.kill).toHaveBeenCalledWith(15);
	readBackEvidence(f, first.body.job.evidence);
	f.raw.getProcess.mockClear();
	f.handle.kill.mockClear();
	const repeated = await f.request("process/cancel", { processId: "job" });
	expect(repeated.body.canceled).toBe(true);
	expect(f.raw.getProcess).not.toHaveBeenCalled();
	expect(f.handle.kill).not.toHaveBeenCalled();
});

describe("workstation readiness cache", () => {
	it("reuses unchanged probes and invalidates placement, generation, and repo changes", async () => {
		const identity = {
			placement: "placement-1",
			generationId: "generation-1",
			repoSha: "a".repeat(40),
		};
		const exec = vi.fn(async (command: string) => ({
			...completeOutput,
			stdout: command.includes(".tedix-container-placement")
				? `placement=${identity.placement}\nrepo=${identity.repoSha}\n`
				: command === "git --version"
					? "git version 2.51.0\n"
					: "gh version 2.80.0\n",
		}));
		const launcher = {
			arm: vi.fn(async () => ({
				bodyKind: "workstation" as const,
				externalId: "test-computer",
				generationId: identity.generationId,
				issuedAt: "2026-10-27T00:00:00.000Z",
				status: "armed" as const,
				tediId: "tedi-1",
				token: "token",
				tokenExpiresAt: "2026-10-28T00:00:00.000Z",
				tokenHash: "hash",
				trackingEnabled: true,
			})),
			exec,
			writeBodyGenerationProof: vi.fn(async () => {}),
		};
		const setOutboundPolicy = vi.fn(async () => {});
		const sandbox = {
			mkdir: vi.fn(async () => {}),
			setOutboundPolicy,
			writeFile: vi.fn(async () => ({ success: true })),
		};
		const values = {
			runtimeBodyLauncher: launcher,
			sandbox,
			tediConfig: {
				...tediConfig,
				secrets: {},
				repoConfig: {
					branch: "main",
					repoUrl: "https://github.com/tedix/tedix.git",
				},
			},
			workstationBodyInstance: { id: "body-id", name: "body-name" },
			workstationRuntimeSelection: {
				leaseId: "lease-1",
				participantTediId: "participant-tedi",
				workstationId: "test-computer",
				workItemId: "work-123",
			},
		};
		const context = {
			get: (key: keyof typeof values) => values[key],
			set: vi.fn(),
		} as unknown as Parameters<typeof prepareWorkstationFast>[0];

		await prepareWorkstationFast(context);
		await prepareWorkstationFast(context);
		const policy = expect.objectContaining({
			leaseId: "lease-1",
			workstationId: "test-computer",
			tediId: "participant-tedi",
			workItemId: "work-123",
			tedixAllowedHosts: ["__tedix-egress-deny-all__.invalid"],
		});
		expect(setOutboundPolicy.mock.calls).toEqual([[policy], [policy]]);
		expect(setOutboundPolicy).toHaveBeenCalledBefore(sandbox.mkdir);
		expect(processMocks.readRepoSyncStatus).toHaveBeenCalledTimes(1);

		for (const [index, update] of [
			{ placement: "placement-2" },
			{ generationId: "generation-2" },
			{ repoSha: "b".repeat(40) },
		].entries()) {
			Object.assign(identity, update);
			await prepareWorkstationFast(context);
			expect(processMocks.readRepoSyncStatus).toHaveBeenCalledTimes(index + 2);
		}
	});
});

function createPreviewLeaseBundleFixture(
	previewOverrides: Record<string, unknown> = {},
) {
	const bundle = createCodingLeaseBundleFixture();
	const lease = bundle.workstationLease as WorkstationLease;
	lease.workItemId = "work-1";
	lease.attemptId = "attempt-1";
	const sessionId = `${lease.workstationId}_dev-server`;
	lease.sessions = [
		{
			...lease.sessions[0]!,
			id: sessionId,
			kind: "dev-server",
			metadata: {
				preview: {
					id: "preview-1",
					mode: "computer_port",
					port: 3000,
					path: "/",
					declaredAt: new Date(Date.now() - 60_000).toISOString(),
					expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
					revokedAt: null,
					leaseId: lease.id,
					workstationId: lease.workstationId,
					sessionId,
					attemptId: "attempt-1",
					workItemId: "work-1",
					...previewOverrides,
				},
			},
			participantId: lease.participants[0]?.id ?? null,
			sessionKey: "tedi-1:dev-server",
		},
	];
	return { ...bundle, workstationLease: lease };
}

describe("workstation preview", () => {
	it("serves browser traffic only from the generation and Attempt that declared the preview", async () => {
		const f = createTestApp();
		const fixture = createPreviewLeaseBundleFixture({
			bodyGenerationId: "generation-1",
		});
		fixture.workstationLease.bodyGenerationId = "generation-1";
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(fixture);
		const request = (headers?: Record<string, string>) =>
			f.requestRaw(
				"preview/browse",
				{ leaseId: "test-lease", previewId: "preview-1", path: "/index.html" },
				headers,
			);
		const trusted = { "X-Service-Binding": "true" };
		expect((await request()).status).toBe(404);
		authorityMocks.getAuthoritativeWorkItemAttempt.mockRejectedValueOnce(
			new Error("stale"),
		);
		expect((await request(trusted)).status).toBe(404);
		fixture.workstationLease.bodyGenerationId = "generation-2";
		expect((await request(trusted)).status).toBe(404);
		expect(f.raw.containerFetch).not.toHaveBeenCalled();
		fixture.workstationLease.bodyGenerationId = "generation-1";
		const response = await request(trusted);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Tedix-Computer-Preview")).toBe("true");
		expect(f.raw.containerFetch).toHaveBeenCalledWith(
			"http://localhost:3000/index.html",
			{ method: "GET", redirect: "manual" },
			3000,
		);
		f.raw.containerFetch.mockResolvedValueOnce(new Response("<html>ok</html>"));
		const opened = await f.request("preview/open", {
			leaseId: "test-lease",
			previewId: "preview-1",
		});
		expect(atob(opened.body.bodyBase64)).toBe("<html>ok</html>");
	});

	it.each([
		{ name: "an undeclared port", input: { port: 9999 }, status: 404 },
		{
			name: "an expired preview",
			preview: { expiresAt: new Date(Date.now() - 1_000).toISOString() },
			status: 403,
		},
		{
			name: "a revoked preview",
			preview: { revokedAt: new Date().toISOString() },
			status: 403,
		},
		{
			name: "another workstation",
			input: { workstationId: "other-computer" },
			status: 403,
		},
		{ name: "another Attempt", input: { attemptId: "attempt-2" }, status: 403 },
		{ name: "another Work Item", input: { workItemId: "work-2" }, status: 403 },
		{ name: "a released lease", released: true, status: 403 },
	])(
		"refuses $name before reaching the container",
		async ({ input, preview, released, status }) => {
			const f = createTestApp();
			const bundle = createPreviewLeaseBundleFixture(preview);
			if (released) bundle.workstationLease.status = "released";
			dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
			const response = await f.request("preview/open", {
				leaseId: "test-lease",
				workstationId: "test-computer",
				...input,
			});
			expect(response.status).toBe(status);
			expect(f.raw.containerFetch).not.toHaveBeenCalled();
		},
	);

	it("truncates an oversized preview after MAX+1 bytes and cancels the stream", async () => {
		const f = createTestApp();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(
			createPreviewLeaseBundleFixture(),
		);
		const chunkSize = 64 * 1024;
		let pulled = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulled >= 50 * 1024 * 1024) return controller.close();
				pulled += chunkSize;
				controller.enqueue(new Uint8Array(chunkSize).fill(97));
			},
			cancel() {
				cancelled = true;
			},
		});
		f.raw.containerFetch.mockResolvedValueOnce(new Response(body));
		const response = await f.request("preview/open", {
			leaseId: "test-lease",
			previewId: "preview-1",
		});
		expect(response.status).toBe(200);
		expect(response.body.truncated).toBe(true);
		expect(atob(response.body.bodyBase64)).toHaveLength(
			WORKSTATION_PREVIEW_MAX_BODY_BYTES,
		);
		expect(cancelled).toBe(true);
		expect(pulled).toBeLessThan(
			WORKSTATION_PREVIEW_MAX_BODY_BYTES + 2 * chunkSize,
		);
	});

	it("ends a never-finishing preview response within the timeout", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const f = createTestApp();
			dbMocks.getWorkstationLeaseBundle.mockResolvedValue(
				createPreviewLeaseBundleFixture(),
			);
			let cancelled = false;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("partial"));
				},
				pull: () => new Promise<void>(() => undefined),
				cancel() {
					cancelled = true;
				},
			});
			f.raw.containerFetch.mockResolvedValueOnce(new Response(body));
			const pending = f.request("preview/open", {
				leaseId: "test-lease",
				previewId: "preview-1",
			});
			await vi.advanceTimersByTimeAsync(
				WORKSTATION_PREVIEW_FETCH_TIMEOUT_MS + 1,
			);
			const response = await pending;
			expect(response.status).toBe(504);
			expect(cancelled).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("revokes a declared preview durably on the session", async () => {
		const f = createTestApp();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(
			createPreviewLeaseBundleFixture(),
		);
		authorityMocks.updateWorkstationSessionMetadata.mockResolvedValueOnce({
			id: "test-computer_dev-server",
		});
		const response = await f.request("preview/revoke", {
			leaseId: "test-lease",
			workstationId: "test-computer",
			previewId: "preview-1",
		});
		expect(response.status).toBe(200);
		expect(response.body.preview.revokedAt).toBeTruthy();
		const write =
			authorityMocks.updateWorkstationSessionMetadata.mock.calls[0]?.[1];
		expect(write.leaseId).toBe("test-lease");
		expect(write.sessionId).toBe("test-computer_dev-server");
		expect(write.metadata.preview.revokedAt).toBeTruthy();
	});
});
