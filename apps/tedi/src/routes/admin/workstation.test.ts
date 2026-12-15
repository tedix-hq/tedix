import {
	createWorkstationLease,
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
import type { AppEnv } from "../../types";
import type {
	WorkstationRuntimeBody,
	WorkstationLaunchResult,
} from "../../workstation/computer-body";
import type { NativeProcessStatus as ProcessStatus } from "@tedix/container-runtime/sandbox";
import { CheckoutAdmissionPendingError } from "../../workstation/checkout-lock";
import { WorkstationDispatchUnknownError } from "../../workstation/computer-body";
import {
	persistWorkstationRecoveryCheckpoint,
	restoreWorkstationRecoveryCheckpoint,
} from "../../workstation/recovery-checkpoint";
const processMocks = vi.hoisted(() => ({
	ensureCleanRepoTreeForTurn: vi.fn(),
	readRepoSyncStatus: vi.fn(),
	syncRepoIfConfigured: vi.fn(),
}));

const githubCredentialMocks = vi.hoisted(() => ({
	hydrateGitHubCliCredentials: vi.fn(),
	hydrateGitIdentity: vi.fn(async () => ({
		email: "developer@example.com",
		name: "CTO",
	})),
	probeGitHubCliCredentials: vi.fn(
		async (): Promise<{ status: string; httpStatus?: number }> => ({
			status: "valid",
		}),
	),
}));

const sandboxDestroyMocks = vi.hoisted(() => ({
	destroySandboxWithTimeout: vi.fn(),
}));

const dbMocks = vi.hoisted(() => {
	const fakeDb = {};
	return {
		fakeDb,
		createDbClient: vi.fn(() => fakeDb),
		getWorkstationLeaseBundle: vi.fn(),
		upsertWorkstationLeaseBundle: vi.fn(
			async (_db: unknown, bundle: unknown) => bundle,
		),
		joinWorkstationLease: vi.fn(),
		releaseWorkstationLease: vi.fn(),
	};
});
const authorityMocks = vi.hoisted(() => ({
	bindWorkstationLeaseRepositoryAuthority: vi.fn(),
	getAuthoritativeWorkItemAttempt: vi.fn(),
	getWorkstationLeaseRowBundle: vi.fn(),
	recordWorkstationLeaseBodyInstance: vi.fn(),
	updateWorkstationLeaseBodyGeneration: vi.fn(),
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
vi.mock("../../workstation/repo-sync", () => processMocks);
vi.mock("../../workstation/github-credentials", () => githubCredentialMocks);
vi.mock("../../workstation/sandbox-destroy", () => sandboxDestroyMocks);
vi.mock("@tedix/db/queries/git-commit-aliases", () => ({
	canonicalCommit: async (_db: unknown, sha: string) => sha,
	createCommitResolver: () => ({ canonicalCommit: async (sha: string) => sha }),
}));
vi.mock("@tedix/db/client", () => ({
	createDbClient: dbMocks.createDbClient,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt:
		authorityMocks.getAuthoritativeWorkItemAttempt,
}));
vi.mock("@tedix/db/queries/workstation-lease-bundle", () => ({
	bindWorkstationLeaseRepositoryAuthority:
		authorityMocks.bindWorkstationLeaseRepositoryAuthority,
	getWorkstationLeaseBundle: authorityMocks.getWorkstationLeaseRowBundle,
	updateWorkstationSessionMetadata:
		authorityMocks.updateWorkstationSessionMetadata,
}));
vi.mock("@tedix/db/queries/workstation-readiness", () => ({
	recordWorkstationLeaseBodyInstance:
		authorityMocks.recordWorkstationLeaseBodyInstance,
}));
vi.mock("@tedix/db/queries/workstation-release", () => ({
	updateWorkstationLeaseBodyGeneration:
		authorityMocks.updateWorkstationLeaseBodyGeneration,
}));
vi.mock("../../workstation/persistence", () => ({
	getWorkstationLeaseBundle: dbMocks.getWorkstationLeaseBundle,
	upsertWorkstationLeaseBundle: dbMocks.upsertWorkstationLeaseBundle,
	joinWorkstationLease: dbMocks.joinWorkstationLease,
	releaseWorkstationLease: dbMocks.releaseWorkstationLease,
}));

import {
	bootstrapInstallInFlight,
	bootstrapInstallLaunchFailedAt,
	repoSyncInFlight,
} from "./workstation/in-flight";
import {
	bootstrapProbeCommand,
	verifiedInstallCommandForLockfile,
} from "./workstation/bootstrap-install";
import {
	probeTool,
	withWorkstationCommitProvenance,
} from "./workstation/process-runtime";
import {
	isWorkstationRequest,
	ensureWorkstationEgressGuard,
} from "./workstation/shared";
import { WORKSTATION_HEADER } from "./workstation/constants";
import {
	workstationSourceArtifactRefs,
	stageWorkstationSpool,
} from "./workstation/process-evidence";
import {
	checkpointNative,
	unpreparedCheckoutProbeCommand,
} from "./workstation/recovery-checkpoint";
import { workstation } from "./workstation/router";
import {
	clearWorkstationReadinessCache,
	prepareWorkstationFast,
} from "./workstation/prepare";
describe("probeTool", () => {
	const execOk = (stdout: string) =>
		vi.fn().mockResolvedValue({ exitCode: 0, stdout, stderr: "" });

	it("omits version entirely when stdout has no version text", async () => {
		// A `version: undefined` property is not JSON, so persisting it fails
		// metadata.tools schema validation and 500s the wake route.
		for (const stdout of ["", "  \n \n"]) {
			const probe = await probeTool(execOk(stdout), "gh --version");
			expect(probe).toStrictEqual({ ok: true });
		}
	});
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
function nativeFixture(
	tediConfigOverrides: Partial<AppEnv["Variables"]["tediConfig"]> = {},
) {
	let currentCommand = "";
	let readiness =
		"packageJson=0\nnodeModules=0\nlockfile=\nlockfileHash=\ndepsReady=0\n";
	const associations = new Map<string, WorkstationLaunchResult>();
	const processes = new Map<string, typeof handle>();
	let state: ProcessStatus = {
		id: "native-1",
		pid: 123,
		command: ["bash", "-lc", "true"],
		startedAt: new Date().toISOString(),
		state: "running",
	};
	const handle = {
		id: "native-1",
		pid: 123,
		exitCode: Promise.resolve(0),
		status: vi.fn(async () => state),
		output: vi.fn(async () => ({
			...completeOutput,
			stdout: currentCommand.includes("packageJson=")
				? readiness
				: currentCommand.includes("rev-parse HEAD")
					? "a".repeat(40)
					: "ready",
		})),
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
			output: vi.fn(async () => ({
				...completeOutput,
				stdout: argv.join(" ").includes("packageJson=")
					? "packageJson=0\nnodeModules=0\nlockfile=\nlockfileHash=\ndepsReady=0\n"
					: argv.join(" ").includes("rev-parse HEAD")
						? "a".repeat(40)
						: "ready",
			})),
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
		readFile: vi.fn(async (path: string) => ({
			size: new TextEncoder().encode(
				path.endsWith("stdout.log")
					? "root and descendant output\n"
					: "error output\n",
			).byteLength,
			content: bytes(
				path.endsWith("stdout.log")
					? "root and descendant output\n"
					: "error output\n",
			),
		})),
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
			id: "tedi-1",
			organizationId: "org_tedix",
			slug: "cto",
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
	const request = async (
		path: string,
		input: Record<string, unknown>,
		headers: Record<string, string> = {},
	) => {
		const response = await app.request(
			`https://tedi/workstation/${path}`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json", ...headers },
				body: JSON.stringify(input),
			},
			env,
		);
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
		app,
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
		setState: (next: ProcessStatus) => {
			state = next;
		},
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
	sandboxDestroyMocks.destroySandboxWithTimeout.mockResolvedValue({
		completed: true,
		timedOut: false,
	});
	dbMocks.getWorkstationLeaseBundle.mockResolvedValue(null);
	authorityMocks.bindWorkstationLeaseRepositoryAuthority.mockImplementation(
		async (_db, input) => input,
	);
	authorityMocks.getAuthoritativeWorkItemAttempt.mockResolvedValue({
		id: "attempt-1",
	});
	authorityMocks.getWorkstationLeaseRowBundle.mockResolvedValue(null);
	authorityMocks.recordWorkstationLeaseBodyInstance.mockResolvedValue(
		undefined,
	);
	authorityMocks.updateWorkstationLeaseBodyGeneration.mockResolvedValue(
		undefined,
	);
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
	githubCredentialMocks.hydrateGitHubCliCredentials.mockResolvedValue({
		configured: true,
		status: "brokered",
	});
	repoSyncInFlight.clear();
	bootstrapInstallInFlight.clear();
	bootstrapInstallLaunchFailedAt.clear();
	clearWorkstationReadinessCache();
});

describe("native spool upload", () => {
	it("uploads exact buffered binary bytes", async () => {
		const data = new Uint8Array([0, 255, 128, 13, 10]);
		const body = {
			readFile: vi.fn(async () => ({ content: data, size: data.byteLength })),
		} as unknown as WorkstationRuntimeBody;
		const put = vi.fn(async () => undefined);
		await stageWorkstationSpool(
			body,
			{ put } as unknown as R2Bucket,
			"/spool",
			"key",
		);
		expect(put).toHaveBeenCalledWith("key", data, expect.anything());
	});
});

describe("native process lifecycle and artifacts", () => {
	it("returns missing separately from an unknown native observation", async () => {
		const f = nativeFixture();
		const missing = await f.request("process/status", { processId: "absent" });
		expect(missing.body.found).toBe(false);
		f.add();
		f.raw.getProcess.mockRejectedValue(new Error("stale incarnation"));
		const stale = await f.request("process/status", { processId: "job" });
		expect(stale.body.job.observation).toBe("unavailable");
		expect(stale.body.job.running).toBe(false);
		expect(stale.body.job.terminal).toBe(false);
		expect(f.raw.launchExecution).not.toHaveBeenCalled();
	});
	it("keeps an unanswered association explicitly unavailable", async () => {
		const f = nativeFixture();
		f.raw.readExecutionAssociation.mockRejectedValue(new Error("offline"));
		const result = await f.request("process/status", { processId: "job" });
		expect(result.body.observation).toBe("unavailable");
		expect(f.raw.launchExecution).not.toHaveBeenCalled();
	});
	it("uploads complete native file streams before publishing evidence", async () => {
		const f = nativeFixture();
		f.add();
		f.finish();
		const writes: string[] = [];
		f.storage.put.mockImplementation(async (key, value) => {
			if (value instanceof ReadableStream) {
				const text = await new Response(value).text();
				expect(text).toMatch(/output/);
			}
			writes.push(key);
			return { etag: "ok" };
		});
		await f.request("process/status", { processId: "job" });
		expect(writes.at(-1)).toMatch(/evidence/);
		expect(writes.length).toBe(3);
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
				if (key.endsWith("evidence.json")) retained = String(value);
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
			for (const method of Object.values(f.raw)) method.mockClear();
			const readback = await f.request("process/status", input);
			expect(readback.body.persistedEvidenceReadback).toBe(true);
			expect(readback.body.job).toMatchObject(terminal);
			for (const method of Object.values(f.raw))
				expect(method).not.toHaveBeenCalled();
		},
	);
	it("settles the delayed peer upload before returning a spool failure", async () => {
		const f = nativeFixture();
		f.add();
		f.finish();
		let release!: () => void, started!: () => void;
		const delayed = new Promise<void>((resolve) => {
			release = resolve;
		});
		const peerStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		f.storage.put.mockImplementation(async (key, value) => {
			if (key.includes("stdout")) throw new Error("stdout upload failed");
			if (key.includes("stderr")) {
				started();
				await delayed;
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
		await peerStarted;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(settled).toBe(false);
		release();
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
	it("waits on native completion and promotes terminal artifacts", async () => {
		const f = nativeFixture();
		f.add();
		const r = await f.request("process/wait", {
			processId: "job",
			timeoutMs: 50,
		});
		expect(r.body.terminal).toBe(true);
		expect(f.handle.waitForExit).toHaveBeenCalledWith({ timeout: 50 });
		expect(f.handle.kill).not.toHaveBeenCalled();
	});
	it("wait expiry is unavailable and never kills or infers still-running", async () => {
		const f = nativeFixture();
		f.add();
		f.handle.waitForExit.mockRejectedValue(new Error("observation timeout"));
		const r = await f.request("process/wait", {
			processId: "job",
			timeoutMs: 5,
		});
		expect(r.body.job).toMatchObject({
			terminal: false,
			running: false,
			observation: "unavailable",
		});
		expect(f.handle.kill).not.toHaveBeenCalled();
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
		let attempts = 0;
		const original = f.raw.launchExecution.getMockImplementation()!;
		f.raw.launchExecution.mockImplementation(async (request) => {
			if (JSON.stringify(request).includes("touch dangerous")) {
				attempts++;
				throw new Error("connection lost after dispatch");
			}
			return original(request);
		});
		const r = await f.request("exec", { command: "touch dangerous" });
		expect(r.body.ok).toBe(false);
		expect(attempts).toBe(1);
		expect(f.raw.destroy).not.toHaveBeenCalled();
	});
	it("cancellation preserves the actual native zero exit after TERM", async () => {
		const f = nativeFixture();
		f.add();
		const r = await f.request("process/cancel", { processId: "job" });
		expect(r.body.canceled).toBe(true);
		expect(r.body.job.exitCode).toBe(0);
		expect(f.handle.kill).toHaveBeenCalledWith(15);
	});
	it("does not claim cancellation when native kill observation fails", async () => {
		const f = nativeFixture();
		f.add();
		f.handle.waitForExit.mockRejectedValue(new Error("stale handle"));
		const r = await f.request("process/cancel", { processId: "job" });
		expect(r.body.canceled).toBe(false);
	});
});

describe("native checkpoint lock and incarnation fences", () => {
	it.each([
		{ truncated: true, timedOut: false },
		{ truncated: false, timedOut: true },
	])("rejects incomplete checkpoint capture even exit0: %j", async (flags) => {
		const f = nativeFixture();
		f.raw.exec.mockResolvedValue({
			...f.handle,
			output: vi.fn(async () => ({ ...completeOutput, ...flags })),
		});
		await expect(
			checkpointNative(f.body, workdir, async () => undefined).exec("capture"),
		).rejects.toThrow(/incomplete|timed out/);
	});
	it("restores a divergent unpublished branch after main advances using the original task base", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tedix-replacement-"));
		const origin = join(dir, "origin"),
			replacement = join(dir, "replacement");
		mkdirSync(origin);
		const env = { ...process.env };
		for (const key of Object.keys(env))
			if (key.startsWith("GIT_")) Reflect.deleteProperty(env, key);
		env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = "Test";
		env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = "test@example.invalid";
		const git = (cwd: string, ...args: string[]) =>
			execFileSync("git", args, {
				cwd,
				env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		try {
			git(origin, "init", "-b", "main");
			writeFileSync(join(origin, "base"), "base");
			git(origin, "add", ".");
			git(origin, "commit", "-m", "base");
			const base = git(origin, "rev-parse", "HEAD");
			git(origin, "checkout", "-b", "task");
			writeFileSync(join(origin, "task"), "unpublished");
			git(origin, "add", ".");
			git(origin, "commit", "-m", "task commit");
			const taskHead = git(origin, "rev-parse", "HEAD");
			writeFileSync(join(origin, "dirty"), "dirty data");
			const store = new Map<string, string>();
			const storage = {
				get: async (key: string) =>
					store.has(key)
						? { etag: "etag", text: async () => store.get(key)! }
						: null,
				put: async (key: string, value: string) => {
					store.set(key, value);
					return { etag: "etag" };
				},
			};
			const native = (cwd: string) => ({
				exec: async (command: string) => {
					const r = spawnSync("bash", ["-c", command], {
						cwd,
						env,
						encoding: "utf8",
					});
					return {
						exitCode: r.status ?? 1,
						stdout: r.stdout,
						stderr: r.stderr,
					};
				},
				writeFile: async (path: string, content: string) => {
					writeFileSync(path, content);
				},
			});
			const common = {
				manifestKey: "manifest",
				storage,
				workdir: origin,
				preparedStartSha: base,
				provenance: {
					taskId: "task",
					leaseId: "lease",
					workstationId: "workstation",
					containerPlacementId: "native-process:old",
				},
				withLockedCheckpoint: async <T>(
					fn: (n: ReturnType<typeof native>) => Promise<T>,
				) => fn(native(origin)),
			};
			expect(
				(
					await persistWorkstationRecoveryCheckpoint({
						...common,
						patchPrefix: "patches",
						reason: "replacement",
					})
				).status,
			).toBe("persisted");
			git(origin, "checkout", "main");
			writeFileSync(join(origin, "main-new"), "concurrent main");
			git(origin, "add", "main-new");
			git(origin, "commit", "-m", "advance main");
			git(dir, "clone", "--branch", "main", origin, replacement);
			git(replacement, "checkout", "--detach", base);
			// Manifest workdir is native-path stable across replacement containers.
			store.set(
				"manifest",
				store.get("manifest")!.replaceAll(origin, replacement),
			);
			const restored = await restoreWorkstationRecoveryCheckpoint({
				...common,
				workdir: replacement,
				provenance: {
					...common.provenance,
					containerPlacementId: "native-process:new",
				},
				withLockedCheckpoint: async (fn) => fn(native(replacement)),
			});
			expect(restored.status, restored.error).toBe("restored");
			expect(git(replacement, "rev-parse", "HEAD")).toBe(taskHead);
			expect(readFileSync(join(replacement, "dirty"), "utf8")).toBe(
				"dirty data",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
describe("native commit execution environment", () => {
	it("replaces stale parent metadata and clears it for unbound commands in real shells", () => {
		const command = `printf '%s\n%s\n' "$TEDIX_COMMIT_WORK_ITEM" "$TEDIX_COMMIT_AGENT_SESSION"`;
		const env = {
			...process.env,
			TEDIX_COMMIT_WORK_ITEM: "stale-item",
			TEDIX_COMMIT_AGENT_SESSION: "kernel:stale",
		};
		const run = (context: {
			workItemId: string | null;
			kernelRunId: string | null;
		}) =>
			execFileSync(
				"bash",
				["-c", withWorkstationCommitProvenance(command, context)],
				{ env, encoding: "utf8" },
			);
		expect(
			run({
				workItemId: "5eed0016-0000-4000-8000-000000000016",
				kernelRunId: "child-a",
			}),
		).toBe("5eed0016-0000-4000-8000-000000000016\nkernel:child-a\n");
		expect(run({ workItemId: null, kernelRunId: "unbound" })).toBe("\n\n");
		expect(run({ workItemId: "partial", kernelRunId: null })).toBe(
			"partial\n\n",
		);
	});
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
		const nativeNode = execFileSync(
			"bun",
			["-e", "process.stdout.write(process.execPath)"],
			{ encoding: "utf8" },
		).trim();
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
	const participant = {
		...bundle.workstationLease.participants[0],
		id: "participant-cto",
		leaseId: "lease-shared",
		status: "active",
		tediId: "tedi-1",
	};
	return {
		workstation: {
			...bundle.workstation,
			id: "workstation-shared",
			status: "ready",
		},
		workstationLease: {
			...bundle.workstationLease,
			id: "lease-shared",
			participants: [participant],
			sessions: [],
			status: "active",
			workstationId: "workstation-shared",
		},
	};
}

function createTestApp(
	tediConfigOverrides: Partial<AppEnv["Variables"]["tediConfig"]> = {},
) {
	const f = nativeFixture(tediConfigOverrides);
	f.env.DB = {} as D1Database;
	return f;
}

describe("shell Computer theme publication", () => {
	it("passes the admitted Artifacts remote to the native process push guard", async () => {
		const host = `${"a".repeat(32)}.artifacts.cloudflare.net`;
		const remote = `https://${host}/git/tedix-prod/cms-theme-tedix-landing.git`;
		const bundle = createCodingLeaseBundleFixture();
		bundle.workstation.metadata = { preparation: "shell" };
		bundle.workstationLease.workItemId = "work-1";
		bundle.workstationLease.attemptId = "attempt-1";
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		processMocks.readRepoSyncStatus.mockResolvedValue({
			configured: false,
			status: "not_configured",
		});
		const f = createTestApp({
			workstationEgress: {
				artifactsRepository: {
					host,
					path: "/git/tedix-prod/cms-theme-tedix-landing.git",
				},
			},
		});
		const response = await f.request("process/start", {
			command: "git push origin cmo/blog-landing-kumo-v22",
			leaseId: bundle.workstationLease.id,
			processId: "theme-push",
		});
		expect(response.status).toBe(200);
		const launched = JSON.stringify(f.raw.launchExecution.mock.calls);
		const decodedScripts = [
			...launched.matchAll(/[A-Za-z0-9+/]{100,}={0,2}/g),
		].map(([encoded]) => {
			try {
				return Buffer.from(encoded, "base64").toString("utf8");
			} catch {
				return "";
			}
		});
		expect(decodedScripts.some((script) => script.includes(remote))).toBe(true);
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
		processMocks.readRepoSyncStatus.mockResolvedValue({
			configured: true,
			status: "updated",
			branch: "main",
			workdir,
			repoUrl: "https://github.com/tedix/tedix.git",
		});
		processMocks.ensureCleanRepoTreeForTurn.mockResolvedValue({
			at: "2026-09-20T00:00:00Z",
			authoritySource: "fresh_preparation",
			branch: "main",
			outcome: "clean",
			startSha: "a".repeat(40),
			turnKey: "attempt-1",
			workdir,
		});

		const first = await f.request("wake", {
			attemptId: "attempt-1",
			leaseId: "test-lease",
			workItemId: "work-1",
		});
		expect(first.status).toBe(200);
		expect(
			authorityMocks.bindWorkstationLeaseRepositoryAuthority,
		).toHaveBeenCalledWith(
			dbMocks.fakeDb,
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
		processMocks.ensureCleanRepoTreeForTurn.mockResolvedValue({
			at: "2026-09-20T00:00:00Z",
			branch: "main",
			outcome: "clean",
			startSha: "b".repeat(40),
			turnKey: "attempt-1",
			workdir,
		});
		processMocks.readRepoSyncStatus.mockResolvedValue({
			configured: true,
			status: "updated",
			branch: "main",
			workdir,
			repoUrl: "https://github.com/tedix/tedix.git",
			treePreflight: {
				authoritySource: "fresh_preparation",
				startSha: "b".repeat(40),
				turnKey: "attempt-1",
			},
		});
		await f.request("wake", {
			attemptId: "attempt-1",
			leaseId: "test-lease",
			workItemId: "work-1",
		});
		expect(
			authorityMocks.bindWorkstationLeaseRepositoryAuthority,
		).not.toHaveBeenCalled();
	});
});
describe("unprepared checkout safety probe", () => {
	it.each([
		"relative/missing",
		"./missing",
		"/home/tedi/workstation/../escape",
		"/home/tedi/workstation/./missing",
		"/tmp/../missing",
		"/tmp/./missing",
	])("rejects noncanonical path before filesystem proof: %s", (target) => {
		const result = spawnSync(
			"bash",
			["-c", unpreparedCheckoutProbeCommand(target)],
			{ encoding: "utf8" },
		);
		expect(result.status).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toBe("");
	});

	it.each(["absent", "empty", "nonempty", "symlink", "symlink-parent", "file"])(
		"classifies %s without following symlinks",
		(state) => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "empty-checkout-")));
			const target = join(root, "repo");
			try {
				if (state === "file") writeFileSync(target, "data");
				else if (state !== "absent") mkdirSync(target);
				if (state === "nonempty")
					writeFileSync(join(target, ".hidden"), "keep");
				let probe = target;
				if (state === "symlink" || state === "symlink-parent") {
					symlinkSync(target, join(root, "link"));
					probe = join(
						root,
						"link",
						...(state === "symlink-parent" ? ["missing"] : []),
					);
				}
				const result = spawnSync(
					"bash",
					["-c", unpreparedCheckoutProbeCommand(probe)],
					{ encoding: "utf8" },
				);
				expect(result.status, result.stderr).toBe(
					state === "absent" || state === "empty" ? 0 : 1,
				);
				if (result.status === 0)
					expect(result.stdout.trim()).toBe("no-checkpoint-needed");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);
	it.each([
		"absent",
		"empty",
		"nonempty",
		"wrong-target",
		"missing-alias",
		"real-alias",
		"canonical-symlink",
		"descendant-symlink",
		"alias-parent-symlink",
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
			const result = spawnSync("bash", ["-c", command], { encoding: "utf8" });
			expect(result.status, result.stderr).toBe(
				state === "absent" || state === "empty" ? 0 : 1,
			);
			if (result.status === 0)
				expect(result.stdout.trim()).toBe("no-checkpoint-needed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("workstation release route", () => {
	beforeEach(() =>
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(
			createCodingLeaseBundleFixture(),
		),
	);
	it("releases a blocked repository-mode lease that never had a checkout", async () => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		bundle.workstationLease.status = "blocked";
		bundle.workstationLease.metadata = {
			repoSync: { configured: false, status: "not_configured" },
		};
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		dbMocks.releaseWorkstationLease.mockImplementation(async () => {
			bundle.workstationLease.status = "released";
			return { ok: true, alreadyReleased: false, bundle };
		});

		const result = await f.request("release", {
			leaseId: "test-lease",
			preserveChanges: true,
		});
		expect(result.body).toMatchObject({
			ok: true,
			workstationLease: { status: "released" },
		});
		expect(dbMocks.releaseWorkstationLease).toHaveBeenCalledOnce();
		expect(f.storage.put).not.toHaveBeenCalled();
	});
	it.each([
		undefined,
		null,
		"",
		42,
		"/tmp/other",
		"relative/repo",
		"/home/tedi/workstation/../other",
		"/home/tedi/workstation/./repo",
		"/home/tedi/workstation/repo\0",
	])(
		"refuses missing or invalid recorded repository path: %s",
		async (recorded) => {
			const f = createTestApp();
			const bundle = createCodingLeaseBundleFixture();
			bundle.workstationLease.metadata = {
				repoSync: { workdir: recorded },
			} as any;
			dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
			const result = await f.request("release", {
				leaseId: "test-lease",
				preserveChanges: true,
				cwd: workdir,
			});
			expect(result.status).toBe(400);
			expect(f.raw.exec).not.toHaveBeenCalled();
			expect(f.raw.writeFile).not.toHaveBeenCalled();
			expect(dbMocks.releaseWorkstationLease).not.toHaveBeenCalled();
			expect(
				sandboxDestroyMocks.destroySandboxWithTimeout,
			).not.toHaveBeenCalled();
		},
	);
	it.each([
		"empty",
		"nonempty",
		"unknown",
		"read-error",
		"truncated",
		"timeout",
		"signal",
		"wrong-path",
		"default-root",
		"authority-changed",
		"lock-lost",
	])("retains unprepared checkout unless safely empty: %s", async (state) => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		bundle.workstationLease.metadata = { repoSync: { workdir } };
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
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
			return { ok: true, alreadyReleased: false, bundle };
		});
		const result = await f.request("release", {
			leaseId: "test-lease",
			preserveChanges: true,
			cwd:
				state === "wrong-path"
					? workdir + "/other"
					: state === "default-root"
						? "/home/tedi/workstation"
						: workdir,
		});
		const safe = ["empty", "wrong-path", "default-root"].includes(state);
		expect(result.body.ok).toBe(safe);
		expect(f.storage.put).not.toHaveBeenCalled();
		if (!safe) {
			expect(dbMocks.releaseWorkstationLease).not.toHaveBeenCalled();
			expect(
				sandboxDestroyMocks.destroySandboxWithTimeout,
			).not.toHaveBeenCalled();
			expect(
				f.raw.writeFile.mock.calls.every(([path]) =>
					path.startsWith("/tmp/tedix-checkout-"),
				),
			).toBe(true);
		}
	});

	it("fences closing through checkpoint publication and retries timed-out cleanup", async () => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		const startSha = "a".repeat(40);
		bundle.workstationLease.metadata = {
			repoSync: { workdir, treePreflight: { startSha, turnKey: "turn" } },
		};
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		let publish!: () => void;
		let begin!: () => void;
		const pending = new Promise<void>((resolve) => {
			publish = resolve;
		});
		const started = new Promise<void>((resolve) => {
			begin = resolve;
		});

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
		f.storage.put.mockImplementation(async () => {
			begin();
			await pending;
			return { etag: "etag" };
		});
		dbMocks.releaseWorkstationLease.mockImplementationOnce(async () => {
			bundle.workstationLease.status = "released";
			return { ok: true, alreadyReleased: false, bundle };
		});
		const destroy = sandboxDestroyMocks.destroySandboxWithTimeout;
		destroy.mockResolvedValueOnce({ completed: false, timedOut: true });

		const input = {
			leaseId: bundle.workstationLease.id,
			preserveChanges: true,
		};
		const release = f.request("release", input);
		await started;
		expect(dbMocks.releaseWorkstationLease).not.toHaveBeenCalled();
		expect(destroy).not.toHaveBeenCalled();
		publish();

		expect((await release).body).toMatchObject({
			ok: false,
			adapterCleanup: { status: "timed_out" },
		});
		expect(dbMocks.releaseWorkstationLease).toHaveBeenCalledWith(
			f.env.API_SERVICE,
			dbMocks.fakeDb,
			input.leaseId,
			expect.objectContaining({ expectedOrganizationId: "org_tedix" }),
		);
		expect(f.raw.snapshotForResume).toHaveBeenCalledBefore(destroy);
		expect(f.raw.deleteFile).not.toHaveBeenCalled();
		expect(f.handle.kill).not.toHaveBeenCalled();

		f.raw.exec.mockClear();
		f.raw.launchExecution.mockClear();
		expect((await f.request("release", input)).body).toMatchObject({
			ok: true,
			alreadyReleased: true,
			adapterCleanup: { status: "destroyed" },
		});
		expect(f.raw.exec).not.toHaveBeenCalled();
		expect(f.raw.launchExecution).not.toHaveBeenCalled();
		expect(dbMocks.releaseWorkstationLease).toHaveBeenCalledOnce();
		expect(destroy).toHaveBeenCalledTimes(2);
	});
	it("continues durable release cleanup when native snapshot creation fails", async () => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		dbMocks.releaseWorkstationLease.mockResolvedValue({
			ok: true,
			alreadyReleased: false,
			bundle,
		});
		f.raw.snapshotForResume.mockRejectedValue(
			new Error("provider snapshot unavailable"),
		);
		const result = await f.request("release", {
			leaseId: "test-lease",
			preserveChanges: false,
		});
		expect(result.body).toMatchObject({
			ok: true,
			nativeSnapshot: {
				status: "failed",
				error: "provider snapshot unavailable",
			},
			adapterCleanup: { status: "destroyed" },
		});
		expect(sandboxDestroyMocks.destroySandboxWithTimeout).toHaveBeenCalledTimes(
			1,
		);
	});
	it("retains the closing body for exact release retry when R2 publication fails", async () => {
		const f = createTestApp();
		const bundle = createCodingLeaseBundleFixture();
		bundle.workstationLease.metadata = {
			repoSync: {
				workdir,
				treePreflight: { startSha: "a".repeat(40), turnKey: "turn" },
			},
		};
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
		f.raw.exec.mockResolvedValue({
			...f.handle,
			output: vi.fn(async () => ({
				...completeOutput,
				stdout: `${"a".repeat(40)}\n\n${btoa("dirty patch")}\n`,
			})),
		});
		f.storage.put.mockRejectedValue(new Error("R2 unavailable"));
		expect(
			(
				await f.request("release", {
					leaseId: "test-lease",
					preserveChanges: true,
					cwd: workdir,
				})
			).body,
		).toMatchObject({ ok: false, checkpoint: { status: "failed" } });
		expect(
			f.raw.writeFile.mock.calls.every(([path]) =>
				path.startsWith("/tmp/tedix-checkout-"),
			),
		).toBe(true);
		expect(dbMocks.releaseWorkstationLease).not.toHaveBeenCalled();
		expect(
			sandboxDestroyMocks.destroySandboxWithTimeout,
		).not.toHaveBeenCalled();
		expect(f.handle.kill).not.toHaveBeenCalled();
	});
	it("rechecks lease authority after native lock acquisition before publishing the gate", async () => {
		const f = createTestApp(),
			bundle = createCodingLeaseBundleFixture();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(bundle);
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
		f.raw.writeFile.mockRejectedValue(new Error("marker write failed"));
		expect(
			(await f.request("release", { leaseId: "test-lease" })).body,
		).toMatchObject({ ok: false });
		expect(dbMocks.releaseWorkstationLease).not.toHaveBeenCalled();
		expect(
			sandboxDestroyMocks.destroySandboxWithTimeout,
		).not.toHaveBeenCalled();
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
				ok: false,
				approvalKind: "workstation.operation",
				approvalRequired: true,
				operationLock,
				reason: "participant_role_requires_approval",
				requestingParticipantId: participant.id,
				requestingParticipantRole: "reviewer",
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

describe("workstation join route", () => {
	const leaseId = "test-lease";
	const seats = [{ tediId: "tedi-devops", role: "specialist" }];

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
			dbMocks.fakeDb,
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
		["organization_mismatch", 403],
		["profile_mismatch", 400],
	])("refuses a join with %s", async (reason, status) => {
		dbMocks.joinWorkstationLease.mockResolvedValue({
			ok: false,
			leaseId,
			reason,
		});
		const result = await createTestApp().request("join", { leaseId, seats });
		expect(result.status).toBe(status);
		expect(result.body).toMatchObject({ ok: false, reason });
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
		const denied = await f.request("process/cancel", {
			processId: "job",
			leaseId: "lease-shared",
			participantId: "reviewer",
		});
		expect(denied.status).toBe(403);
		expect(f.handle.kill).not.toHaveBeenCalled();
		shared.workstationLease.participants[1]!.role = "operator";
		const allowed = await f.request("process/cancel", {
			processId: "job",
			leaseId: "lease-shared",
			participantId: "reviewer",
		});
		expect(allowed.body.canceled).toBe(true);
		expect(allowed.body.job.evidence.participantId).toBe("owner");
	});
	it("does not duplicate a running bootstrap or retry a terminal timed-out bootstrap", async () => {
		for (const timedOut of [false, true]) {
			const f = nativeFixture();
			f.add("bootstrap-install");
			f.setReadiness(
				"packageJson=1\nnodeModules=1\nlockfile=bun.lock\nlockfileHash=" +
					"a".repeat(64) +
					"\ndepsReady=0\ninstallProcessId=bootstrap-install\n",
			);
			if (timedOut) f.finish({ code: 0, timedOut: true });
			const result = await f.request("wake", {});
			expect(result.body.bootstrap.installStatus).toBe(
				timedOut ? "timed_out" : "running",
			);
			expect(
				f.raw.launchExecution.mock.calls.some(([request]) =>
					request.metadata?.command.includes("bun install"),
				),
			).toBe(false);
		}
	});
	it("accepts an exact dependency marker only with a durable successful install receipt", async () => {
		const readiness =
			"packageJson=1\nnodeModules=1\nlockfile=bun.lock\nlockfileHash=" +
			"a".repeat(64) +
			"\ndepsReady=1\ninstallProcessId=bootstrap-install\n";
		const proven = nativeFixture();
		proven.setReadiness(readiness);
		proven.associations.set("bootstrap-install", {
			state: "terminal",
			executionId: "bootstrap-install",
			nativeId: "expired-native",
			exitCode: 0,
			startedAt: "2026-09-20T00:00:00Z",
			endedAt: "2026-09-20T00:00:01Z",
			timedOut: false,
		});
		proven.raw.getProcess.mockImplementation(async (id?: string) => {
			if (id === "expired-native") throw new Error("native process expired");
			return proven.handle;
		});
		const ready = await proven.request("wake", {});
		expect(ready.body.bootstrap).toMatchObject({
			depsReady: true,
			installStatus: "ready",
			nextAction: null,
		});
		expect(proven.raw.getProcess).not.toHaveBeenCalledWith("expired-native");

		const unknown = nativeFixture();
		unknown.setReadiness(readiness);
		unknown.associations.set("bootstrap-install", {
			state: "unknown",
			executionId: "bootstrap-install",
			observation: "unavailable",
		});
		const waiting = await unknown.request("wake", {});
		expect(waiting.body.bootstrap).toMatchObject({
			depsReady: false,
			installStatus: "running",
			nextAction: "wait_for_install_process",
		});
		expect(
			unknown.raw.launchExecution.mock.calls.some(([request]) =>
				request.metadata?.command.includes("bun install"),
			),
		).toBe(false);
	});
	it.each([
		{
			name: "nonzero exit",
			receipt: { exitCode: 1, timedOut: false },
			status: "failed",
		},
		{
			name: "timeout",
			receipt: { exitCode: 124, timedOut: true },
			status: "timed_out",
		},
		{
			name: "native error",
			receipt: {
				exitCode: null,
				timedOut: false,
				error: "native install failed",
			},
			status: "failed",
		},
	])(
		"does not let an old matching marker hide a retained $name",
		async ({ receipt, status }) => {
			const f = nativeFixture();
			f.setReadiness(
				"packageJson=1\nnodeModules=1\nlockfile=bun.lock\nlockfileHash=" +
					"a".repeat(64) +
					"\ndepsReady=1\ninstallProcessId=bootstrap-install\n",
			);
			f.associations.set("bootstrap-install", {
				state: "terminal",
				executionId: "bootstrap-install",
				nativeId: "expired-native",
				startedAt: "2026-09-20T00:00:00Z",
				endedAt: "2026-09-20T00:00:01Z",
				...receipt,
			});
			const result = await f.request("wake", {});
			expect(result.body.bootstrap).toMatchObject({
				depsReady: false,
				installStatus: status,
			});
			expect(
				f.raw.launchExecution.mock.calls.some(([request]) =>
					request.metadata?.command.includes("bun install"),
				),
			).toBe(false);
		},
	);
	it("requires matching dependency readiness before a typed test job", async () => {
		const f = nativeFixture();
		f.setReadiness(
			"packageJson=1\nnodeModules=1\nlockfile=bun.lock\nlockfileHash=" +
				"a".repeat(64) +
				"\ndepsReady=0\n",
		);
		const result = await f.request("process/start", {
			processId: "test",
			kind: "tests",
			command: "run-dangerous-test",
		});
		expect(result.status).toBe(409);
		expect(
			f.raw.launchExecution.mock.calls.some(
				([request]) => request.executionId === "test",
			),
		).toBe(false);
	});
});

describe("preflight admission readiness", () => {
	it.each([
		new CheckoutAdmissionPendingError("native-contention", "contention"),
		new CheckoutAdmissionPendingError("native-deadline", "observation"),
		new WorkstationDispatchUnknownError("native-unknown"),
	])(
		"keeps ambiguous preflight pending with its original identity: %s",
		async (failure) => {
			const f = nativeFixture();
			processMocks.ensureCleanRepoTreeForTurn.mockRejectedValue(failure);
			const response = await f.request("wake", { workItemId: "turn" });
			expect(response.body).toMatchObject({
				ok: true,
				ready: false,
				workstation: { status: "provisioning" },
				repoSync: { status: "syncing", executionId: failure.executionId },
			});
			expect(f.raw.destroy).not.toHaveBeenCalled();
		},
	);
	it("keeps a definite preflight failure blocked", async () => {
		const f = nativeFixture();
		processMocks.ensureCleanRepoTreeForTurn.mockRejectedValue(
			new Error("Native prepared base does not match task authority"),
		);
		const response = await f.request("wake", { workItemId: "turn" });
		expect(response.body).toMatchObject({
			ok: false,
			ready: false,
			workstation: { status: "blocked" },
			repoSync: { status: "refused" },
		});
	});
});

describe("bootstrap and native preview policy", () => {
	const missing = `packageJson=1\nnodeModules=0\nlockfile=bun.lock\nlockfileHash=${"a".repeat(64)}\ndepsReady=0\n`;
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
});

it("leaves legacy and body-claimed terminal artifacts private", async () => {
	const f = nativeFixture();
	f.add("artifact-job", { kernelRunId: "child-run", workItemId: "work" });
	f.finish();
	const fetch = vi.fn(async () => Response.json({ ok: true }));
	f.env.API_SERVICE = { fetch } as unknown as Fetcher;
	const result = await f.request("process/status", {
		processId: "artifact-job",
		conversationId: "forged:conversation",
		kernelRunId: "child-run",
	});
	expect(result.body.job.artifactRefs).toHaveLength(3);
	expect(result.body.job.artifactRowPersistence).toMatchObject({
		reason: "conversation_provenance_unavailable",
		status: "skipped",
	});
	expect(fetch).not.toHaveBeenCalled();
	const legacyEvidence = result.body.job.evidence;
	f.storage.get.mockImplementation(async (key) =>
		key.endsWith("evidence.json")
			? { text: async () => JSON.stringify(legacyEvidence) }
			: { text: async () => "" },
	);
	const replay = await f.request("process/status", {
		processId: "artifact-job",
		conversationId: "forged:on-replay",
	});
	expect(replay.body.job.artifactRowPersistence).toMatchObject({
		status: "skipped",
	});
	expect(fetch).not.toHaveBeenCalled();
});

it.each([
	{
		name: "verified runtime",
		headers: { "X-Service-Binding": "true", "X-Tedix-Tedi-Id": "tedi-1" },
		runId: "child-run",
		expected: true,
	},
	{
		name: "wrong tedi",
		headers: { "X-Service-Binding": "true", "X-Tedix-Tedi-Id": "other-tedi" },
		runId: "child-run",
		expected: false,
	},
	{
		name: "cross-run",
		headers: { "X-Service-Binding": "true", "X-Tedix-Tedi-Id": "tedi-1" },
		runId: "other-run",
		expected: false,
	},
])(
	"binds process conversation provenance only for $name",
	async ({ headers, runId, expected }) => {
		const f = nativeFixture();
		const started = await f.request(
			"process/start",
			{
				command: "printf test",
				kernelRunId: "child-run",
				processId: "artifact-job",
			},
			{
				...(headers as Record<string, string>),
				"X-Tedix-Workstation-Conversation-Id": "cto:home-child",
				"X-Tedix-Workstation-Run-Id": runId,
			},
		);
		expect(started.body.ok).toBe(true);
		const persisted = f.associations.get("artifact-job")?.metadata?.context;
		expect(persisted?.conversationId).toBe(expected ? "cto:home-child" : null);
		// The fixture's native process handle follows its pre-seeded association.
		// Rehydrate the exact start metadata through that handle for terminal readback.
		f.add("artifact-job", persisted ?? {});
		f.finish();
		const fetch = vi.fn(async (_request: Request) =>
			Response.json({ ok: true }),
		);
		f.env.API_SERVICE = { fetch } as unknown as Fetcher;
		const observed = await f.request("process/status", {
			processId: "artifact-job",
			conversationId: "forged:status",
		});
		const records = fetch.mock.calls
			.map(([request]) => request)
			.filter((request) =>
				request.url.includes("cognitiveRuntime/recordArtifact"),
			);
		expect(records).toHaveLength(expected ? 3 : 0);
		expect(
			workstationSourceArtifactRefs(observed.body.job.artifactRefs),
		).toHaveLength(3);
		if (expected) {
			for (const request of records) {
				const data = (await request.json()) as {
					json: { conversationId: string; runId: string; tediId: string };
				};
				expect(data.json).toMatchObject({
					conversationId: "cto:home-child",
					runId: "child-run",
					tediId: "tedi-1",
				});
			}
			const evidence = observed.body.job.evidence;
			f.storage.get.mockImplementation(async (key) =>
				key.endsWith("evidence.json")
					? { text: async () => JSON.stringify(evidence) }
					: null,
			);
			fetch.mockClear();
			const retry = await f.request("process/status", {
				processId: "artifact-job",
			});
			expect(retry.body.persistedEvidenceReadback).toBe(true);
			expect(retry.body.job.artifactRowPersistence).toMatchObject({
				reason: "evidence_already_persisted",
				status: "skipped",
			});
			expect(fetch).not.toHaveBeenCalled();
		} else {
			expect(observed.body.job.artifactRowPersistence).toMatchObject({
				reason: "conversation_provenance_unavailable",
				status: "skipped",
			});
		}
	},
);

it("does not register a process attributed to another tedi as the route owner", async () => {
	const f = nativeFixture();
	f.add("cross-owner", {
		conversationId: "other:conversation",
		kernelRunId: "other-run",
		participantTediId: "other-tedi",
	});
	f.finish();
	const fetch = vi.fn(async () => Response.json({ ok: true }));
	f.env.API_SERVICE = { fetch } as unknown as Fetcher;
	const result = await f.request("process/status", {
		processId: "cross-owner",
	});
	expect(result.body.job.artifactRowPersistence).toMatchObject({
		reason: "conversation_provenance_unavailable",
		status: "skipped",
	});
	expect(fetch).not.toHaveBeenCalled();
});

it("reuses an authorized persisted cancellation without killing again", async () => {
	const f = nativeFixture();
	f.add();
	const first = await f.request("process/cancel", { processId: "job" });
	const evidence = first.body.job.evidence;
	f.storage.get.mockImplementation(async (key) =>
		key.endsWith("evidence.json")
			? { text: async () => JSON.stringify(evidence) }
			: { text: async () => "" },
	);
	f.raw.getProcess.mockClear();
	f.handle.kill.mockClear();
	const repeated = await f.request("process/cancel", { processId: "job" });
	expect(repeated.body.canceled).toBe(true);
	expect(f.raw.getProcess).not.toHaveBeenCalled();
	expect(f.handle.kill).not.toHaveBeenCalled();
});

describe("workstation readiness cache", () => {
	it("reuses unchanged probes and invalidates placement, generation, and repo changes", async () => {
		let placement = "placement-1";
		let generationId = "generation-1";
		let repoSha = "a".repeat(40);
		const exec = vi.fn(async (command: string) => ({
			...completeOutput,
			stdout: command.includes(".tedix-container-placement")
				? `placement=${placement}\nrepo=${repoSha}\n`
				: command === "git --version"
					? "git version 2.51.0\n"
					: "gh version 2.80.0\n",
		}));
		const launcher = {
			arm: vi.fn(async () => ({
				bodyKind: "workstation" as const,
				externalId: "test-computer",
				generationId,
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
		const config = {
			id: "tedi-1",
			organizationId: "org_tedix",
			repoConfig: {
				branch: "main",
				repoUrl: "https://github.com/tedix/tedix.git",
			},
			slug: "cto",
			secrets: {},
		} as AppEnv["Variables"]["tediConfig"];
		const sandbox = {
			mkdir: vi.fn(async () => {}),
			setOutboundPolicy: vi.fn(async () => {}),
			writeFile: vi.fn(async () => ({ success: true })),
		};
		const values = {
			runtimeBodyLauncher: launcher,
			sandbox,
			tediConfig: config,
			workstationBodyInstance: { id: "body-id", name: "body-name" },
			workstationRuntimeSelection: {
				leaseId: "lease-1",
				participantTediId: "tedi-1",
				workstationId: "test-computer",
			},
		};
		const context = {
			get: (key: keyof typeof values) => values[key],
			set: vi.fn(),
		} as unknown as Parameters<typeof prepareWorkstationFast>[0];

		await prepareWorkstationFast(context);
		await prepareWorkstationFast(context);
		expect(processMocks.readRepoSyncStatus).toHaveBeenCalledTimes(1);
		expect(
			exec.mock.calls.filter(([command]) => command === "git --version"),
		).toHaveLength(1);
		expect(
			exec.mock.calls.filter(([command]) => command === "gh --version"),
		).toHaveLength(1);

		placement = "placement-2";
		await prepareWorkstationFast(context);
		expect(processMocks.readRepoSyncStatus).toHaveBeenCalledTimes(2);

		generationId = "generation-2";
		await prepareWorkstationFast(context);
		expect(processMocks.readRepoSyncStatus).toHaveBeenCalledTimes(3);

		repoSha = "b".repeat(40);
		await prepareWorkstationFast(context);
		expect(processMocks.readRepoSyncStatus).toHaveBeenCalledTimes(4);
	});
});

it("keeps episode identity on repeated pre-boot policy installation", async () => {
	const selection = {
		leaseId: "episode-lease",
		workstationId: "episode-computer",
		participantTediId: "participant-tedi",
		workItemId: "work-123",
	};
	const setOutboundPolicy = vi.fn(async () => {});
	const writeBodyGenerationProof = vi.fn();
	const values = {
		tediConfig: {
			id: "tedi-1",
			organizationId: "org_tedix",
			slug: "cto",
			secrets: {},
		},
		workstationRuntimeSelection: selection,
		sandbox: { setOutboundPolicy },
		runtimeBodyLauncher: { writeBodyGenerationProof },
	};
	const context = {
		get: (key: keyof typeof values) => values[key],
		set: vi.fn(),
	} as unknown as Parameters<typeof ensureWorkstationEgressGuard>[0];

	const expected = expect.objectContaining({
		leaseId: selection.leaseId,
		workstationId: selection.workstationId,
		tediId: selection.participantTediId,
		workItemId: selection.workItemId,
		tedixAllowedHosts: ["__tedix-egress-deny-all__.invalid"],
	});
	await ensureWorkstationEgressGuard(context);
	await ensureWorkstationEgressGuard(context);
	expect(setOutboundPolicy).toHaveBeenNthCalledWith(1, expected);
	expect(setOutboundPolicy).toHaveBeenNthCalledWith(2, expected);
	expect(writeBodyGenerationProof).not.toHaveBeenCalled();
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
			f.app.request(
				"https://tedi/workstation/preview/browse",
				{
					method: "POST",
					headers,
					body: JSON.stringify({
						leaseId: fixture.workstationLease.id,
						previewId: "preview-1",
						path: "/index.html",
					}),
				},
				f.env,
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
	});

	it("opens the declared preview under the active lease", async () => {
		const f = createTestApp();
		dbMocks.getWorkstationLeaseBundle.mockResolvedValue(
			createPreviewLeaseBundleFixture(),
		);
		f.raw.containerFetch.mockResolvedValueOnce(new Response("<html>ok</html>"));
		const response = await f.request("preview/open", {
			leaseId: "test-lease",
			previewId: "preview-1",
		});
		expect(response.status).toBe(200);
		expect(atob(response.body.bodyBase64)).toBe("<html>ok</html>");
		expect(f.raw.containerFetch).toHaveBeenCalledWith(
			"http://localhost:3000/",
			undefined,
			3000,
		);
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
