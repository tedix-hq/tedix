import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	existsSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { TediConfig } from "../types";
import type { startCheckoutOperation } from "./checkout-lock";
import type {
	WorkstationExecutionStatus,
	WorkstationRuntimeBody,
} from "./computer-body";

type CheckoutInput = Parameters<typeof startCheckoutOperation>[1];
vi.mock("@cloudflare/sandbox", () => ({
	ProcessWaitTimeoutError: class extends Error {},
}));
vi.mock("./computer-body", async (original) => ({
	...(await original<typeof import("./computer-body")>()),
	workstationExec: (body: ReturnType<typeof setup>["body"], command: string) =>
		body.run(command),
	workstationExecutionStatus: (
		body: ReturnType<typeof setup>["body"],
		id: string,
	) => body.status(id),
}));
vi.mock("./checkout-lock", () => ({
	startCheckoutOperation: async (
		body: ReturnType<typeof setup>["body"],
		input: CheckoutInput,
	) => {
		await input.authorize();
		return body.start(input);
	},
}));
import { WorkstationDispatchUnknownError } from "./computer-body";
import { ensureCleanRepoTreeForTurn } from "./repo-preflight";
import {
	readRepoSyncStatus,
	syncRepoIfConfigured,
	type RepoSyncOptions,
} from "./repo-sync";

// Ignore host Git configuration, identity overrides, hooks and signing that can
// launch external processes during the fixture's quarantine commits.
const fixtureEnv: NodeJS.ProcessEnv = {
	...Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) =>
				key === "GIT_EXEC_PATH" ||
				(!key.startsWith("GIT_") &&
					!key.startsWith("TEDIX_COMMIT_") &&
					!key.startsWith("TEDIX_PUSH_") &&
					key !== "BASH_ENV" &&
					key !== "ENV"),
		),
	),
	GIT_ATTR_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_TERMINAL_PROMPT: "0",
};

const output = (command: string) => {
	const result = spawnSync("bash", ["-c", command], {
		env: fixtureEnv,
		encoding: "utf8",
		maxBuffer: 8 * 1024 * 1024,
		timeout: 30000,
	});
	if (result.error) throw result.error;
	return {
		exitCode: result.status ?? 1,
		stdout: result.stdout,
		stderr: result.stderr,
		truncated: false,
		timedOut: false,
	};
};
const git = (cwd: string, ...args: string[]) => {
	const r = spawnSync("git", ["-C", cwd, ...args], {
		env: fixtureEnv,
		encoding: "utf8",
		timeout: 30000,
	});
	if (r.status !== 0) throw new Error(r.stderr);
	return r.stdout.trim();
};
async function fixture(run: (f: ReturnType<typeof setup>) => Promise<void>) {
	const f = setup();
	try {
		await run(f);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
}
function createSeed() {
	const root = mkdtempSync(join(tmpdir(), "repo-transaction-")),
		source = join(root, "source"),
		origin = join(root, "origin.git"),
		workdir = join(root, "repos", "team", "repo");
	mkdirSync(source);
	git(source, "init", "-b", "main");
	git(source, "config", "user.name", "Test");
	git(source, "config", "user.email", "test@example.com");
	writeFileSync(join(source, "tracked"), "base\n");
	writeFileSync(join(source, ".gitignore"), "node_modules/\n");
	git(source, "add", ".");
	git(source, "commit", "-m", "base");
	git(root, "clone", "--bare", source, origin);
	mkdirSync(join(root, "repos", "team"), { recursive: true });
	git(root, "clone", origin, workdir);
	return { root, source, origin, workdir };
}
let seed: ReturnType<typeof createSeed> | undefined;
beforeAll(() => {
	seed = createSeed();
});
afterAll(() => {
	if (seed) rmSync(seed.root, { recursive: true, force: true });
});
function setup() {
	if (!seed) throw new Error("repository transaction seed is unavailable");
	const root = mkdtempSync(join(tmpdir(), "repo-transaction-")),
		source = join(root, "source"),
		origin = join(root, "origin.git"),
		workdir = join(root, "repos", "team", "repo");
	mkdirSync(join(root, "repos", "team"), { recursive: true });
	cpSync(seed.source, source, { recursive: true });
	cpSync(seed.origin, origin, { recursive: true });
	cpSync(seed.workdir, workdir, { recursive: true });
	const workdirConfig = join(workdir, ".git", "config");
	writeFileSync(
		workdirConfig,
		readFileSync(workdirConfig, "utf8").replace(seed.origin, origin),
	);
	const statuses = new Map<
		string,
		Omit<WorkstationExecutionStatus, "observation">
	>();
	const body = {
		run: vi.fn(async (command: string) => output(command)),
		status: vi.fn(
			async (id: string) =>
				statuses.get(id) ?? {
					found: false,
					terminal: false,
					running: false,
					exitCode: null,
				},
		),
		start: vi.fn(async (input: CheckoutInput) => {
			const id = input.executionId ?? "transaction";
			const result = output(input.command);
			statuses.set(id, {
				found: true,
				terminal: true,
				running: false,
				...result,
			});
			return {
				id,
				process: { id: "native-" + id, output: async () => result },
			};
		}),
	};
	const config = {
		id: "tedi-1",
		slug: "cto",
		organizationId: "org",
		repoConfig: {
			repoUrl: "file://" + origin,
			worktreePath: workdir,
			branch: "main",
		},
	};
	const options = { reposRoot: join(root, "repos"), turnKey: "turn-1" };
	const native = body as unknown as WorkstationRuntimeBody;
	const tedi = config as TediConfig;
	const preflightMarker = workdir + ".tree-preflight.json";
	const cloneMarker = workdir + ".sync-process.json";
	return {
		root,
		origin,
		workdir,
		body,
		statuses,
		preflightMarker,
		cloneMarker,
		advanceOrigin() {
			writeFileSync(join(source, "tracked"), "new main");
			git(source, "commit", "-am", "new main");
			git(source, "push", origin, "main");
			return git(source, "rev-parse", "HEAD");
		},
		preflight: (overrides?: RepoSyncOptions) =>
			ensureCleanRepoTreeForTurn(native, tedi, { ...options, ...overrides }),
		sync: (
			overrides?: RepoSyncOptions,
			repoConfig: TediConfig["repoConfig"] = config.repoConfig,
		) =>
			syncRepoIfConfigured(
				native,
				{ ...tedi, repoConfig },
				{ ...options, ...overrides },
			),
		status: () => readRepoSyncStatus(native, tedi, options),
		retainClone(processId: string, repoUrl = config.repoConfig.repoUrl) {
			writeFileSync(
				cloneMarker,
				JSON.stringify({
					processId,
					branch: "main",
					repoUrl,
					startedAt: new Date().toISOString(),
				}),
			);
		},
		useRepoUrl(repoUrl: string) {
			config.repoConfig.repoUrl = repoUrl;
		},
	};
}

describe("finite repository transaction", () => {
	it("keeps unsupported strategies and absent repositories inert", () =>
		fixture(async (f) => {
			expect(await f.sync({}, null)).toMatchObject({
				configured: false,
				status: "not_configured",
			});
			expect(await f.sync({ repoStrategy: "artifact-fs" })).toMatchObject({
				configured: true,
				status: "unsupported_strategy",
			});
			expect(f.body.start).not.toHaveBeenCalled();
		}));
	it("fetches and records the new base only after shared observation", () =>
		fixture(async (f) => {
			const startSha = f.advanceOrigin();
			expect(await f.preflight()).toMatchObject({
				authoritySource: "fresh_preparation",
				outcome: "clean",
				startSha,
			});
			expect(f.body.start.mock.calls.map(([input]) => input.mode)).toEqual([
				"shared",
				"exclusive",
			]);
			expect(git(f.workdir, "config", "tedix.preparedStartSha")).toBe(startSha);
		}));
	it("rescues prior-turn changes and leaves ignored dependencies in place", () =>
		fixture(async (f) => {
			await f.preflight();
			writeFileSync(join(f.workdir, "tracked"), "changed\n");
			writeFileSync(join(f.workdir, "untracked"), "new\n");
			mkdirSync(join(f.workdir, "node_modules"));
			const cached = join(f.workdir, "node_modules", "cached");
			writeFileSync(cached, "keep");
			const result = await f.preflight({ turnKey: "turn-2" });
			expect(result?.outcome, result?.reason).toBe("quarantined");
			expect(git(f.workdir, "show", result!.rescueBranch + ":tracked")).toBe(
				"changed",
			);
			expect(git(f.workdir, "show", result!.rescueBranch + ":untracked")).toBe(
				"new",
			);
			expect(git(f.workdir, "status", "--porcelain")).toBe("");
			expect(readFileSync(cached, "utf8")).toBe("keep");
		}));
	it("retains refusal and dirty bytes after a quarantine commit fails", () =>
		fixture(async (f) => {
			writeFileSync(join(f.workdir, "tracked"), "must survive");
			git(f.workdir, "config", "commit.gpgsign", "true");
			git(f.workdir, "config", "gpg.program", "/nonexistent-gpg");
			const result = await f.preflight();
			expect(result?.outcome).toBe("refused");
			expect(readFileSync(join(f.workdir, "tracked"), "utf8")).toBe(
				"must survive",
			);
			expect(await f.preflight()).toMatchObject({
				outcome: "refused",
				authoritySource: "observed_marker",
			});
		}));
	it("revokes a previous prepared SHA on failed preparation", () =>
		fixture(async (f) => {
			git(f.workdir, "config", "tedix.preparedStartSha", "a".repeat(40));
			git(f.workdir, "remote", "set-url", "origin", "/missing-origin");
			expect((await f.preflight())?.outcome).toBe("refused");
			expect(
				spawnSync(
					"git",
					["-C", f.workdir, "config", "--get", "tedix.preparedStartSha"],
					{ env: fixtureEnv },
				).status,
			).toBe(1);
		}));
	it("refuses malformed turn authority without changing dirty work", () =>
		fixture(async (f) => {
			writeFileSync(f.preflightMarker, "broken");
			writeFileSync(join(f.workdir, "tracked"), "keep");
			await expect(f.preflight()).rejects.toThrow();
			expect(readFileSync(join(f.workdir, "tracked"), "utf8")).toBe("keep");
		}));
	it("refuses restoration over dirty replacement bytes", () =>
		fixture(async (f) => {
			const first = await f.preflight();
			rmSync(f.preflightMarker);
			writeFileSync(join(f.workdir, "tracked"), "keep");
			await expect(f.preflight({ originalPreflight: first! })).rejects.toThrow(
				"dirty",
			);
			expect(readFileSync(join(f.workdir, "tracked"), "utf8")).toBe("keep");
		}));
	it("does not accept a local marker with a different original base", () =>
		fixture(async (f) => {
			const first = await f.preflight();
			await expect(
				f.preflight({
					originalPreflight: { ...first!, startSha: "a".repeat(40) },
				}),
			).rejects.toThrow("does not match");
		}));
	it("holds the clone claim until terminal success is finalized", () =>
		fixture(async (f) => {
			rmSync(f.workdir, { recursive: true });
			mkdirSync(f.workdir);
			writeFileSync(join(f.workdir, "unknown"), "keep");

			const started = await f.sync();
			expect(started).toMatchObject({
				status: "syncing",
				executionState: "running",
				executionId: expect.any(String),
				orphanedPath: expect.any(String),
			});
			if (!started.configured) throw new Error("Expected a clone to start");
			expect(readFileSync(join(started.orphanedPath!, "unknown"), "utf8")).toBe(
				"keep",
			);
			const executionId = started.executionId!;
			const terminal = f.statuses.get(executionId)!;
			const pending = { status: "syncing", executionId };
			f.body.start.mockClear();
			f.statuses.set(executionId, {
				found: true,
				running: true,
				terminal: false,
				exitCode: null,
			});
			expect(await f.sync()).toMatchObject({
				...pending,
				executionState: "running",
			});
			f.statuses.set(executionId, terminal);
			expect(await f.status()).toMatchObject({
				...pending,
				executionState: "terminal",
			});
			f.statuses.delete(executionId);
			const missingEvidence = {
				...pending,
				executionState: "admitting",
			};
			expect(await f.status()).toMatchObject(missingEvidence);
			expect(await f.sync()).toMatchObject(missingEvidence);
			expect(f.body.start).not.toHaveBeenCalled();

			f.statuses.set(executionId, terminal);
			expect(await f.sync()).toMatchObject({ status: "updated" });
			expect(git(f.workdir, "config", "core.hooksPath")).toBe(".githooks");
			expect(git(f.workdir, "config", "tedix.workstationCheckout")).toBe(
				"true",
			);
			expect(
				existsSync(join(f.workdir, ".git", "tedix-workstation-repo.json")),
			).toBe(true);
			f.statuses.delete(executionId);
			expect(await f.status()).toMatchObject({ status: "updated" });
		}));
	it("reports GitHub access recovery on sync and status without relaunching a denied clone", () =>
		fixture(async (f) => {
			f.useRepoUrl("https://github.com/example/project.git");
			const executionId = "denied-clone";
			f.retainClone(executionId);
			const claim = readFileSync(f.cloneMarker, "utf8");
			f.statuses.set(executionId, {
				found: true,
				running: false,
				terminal: true,
				exitCode: 128,
				stderr: "fatal: 403 Egress blocked: Blocked host",
			});
			for (const operation of [f.sync, f.status]) {
				expect(await operation()).toMatchObject({
					status: "failed",
					executionId,
					error: expect.stringContaining(
						"Do not retry git clone or push until access changes",
					),
				});
			}
			expect(f.body.start).not.toHaveBeenCalled();
			expect(readFileSync(f.cloneMarker, "utf8")).toBe(claim);
		}));
	it("leaves a mismatched clone claim intact during status reads", () =>
		fixture(async (f) => {
			f.retainClone("other", "file:///other.git");
			const claim = readFileSync(f.cloneMarker, "utf8");
			expect(await f.status()).toMatchObject({ status: "failed" });
			expect(f.body.start).not.toHaveBeenCalled();
			expect(readFileSync(f.cloneMarker, "utf8")).toBe(claim);
		}));
	it("refuses an unreadable clone claim without launch", () =>
		fixture(async (f) => {
			writeFileSync(f.cloneMarker, "invalid");
			expect(await f.sync()).toMatchObject({ status: "failed" });
			expect(f.body.start).not.toHaveBeenCalled();
		}));
	it("keeps clone identity on a lost native launch response", () =>
		fixture(async (f) => {
			rmSync(f.workdir, { recursive: true });
			const start = f.body.start.getMockImplementation()!;
			f.body.start.mockImplementation(async (input) => {
				if (input.executionId)
					throw new WorkstationDispatchUnknownError(input.executionId);
				return start(input);
			});
			const started = await f.sync();
			expect(started).toMatchObject({
				status: "syncing",
				executionState: "admitting",
				executionId: expect.any(String),
			});
			if (!started.configured) throw new Error("Expected a clone attempt");
			f.body.start.mockClear();
			f.body.status.mockRejectedValueOnce(
				new Error("Native status unavailable"),
			);
			expect(await f.status()).toMatchObject({
				status: "syncing",
				executionId: started.executionId,
				executionState: "admitting",
			});
			expect(f.body.start).not.toHaveBeenCalled();
		}));
	it("rechecks clone identity inside the decision transaction", () =>
		fixture(async (f) => {
			const start = f.body.start.getMockImplementation()!;
			f.body.start.mockImplementationOnce(async (input) => {
				f.retainClone("concurrent");
				return start(input);
			});
			expect(await f.sync()).toMatchObject({
				status: "syncing",
				executionId: "concurrent",
			});
			expect(f.body.start).toHaveBeenCalledTimes(1);
		}));
	it("preserves same-turn work under shared observation without trusting marker freshness", () =>
		fixture(async (f) => {
			const first = await f.preflight();
			writeFileSync(
				f.preflightMarker,
				JSON.stringify({ ...first, authoritySource: "fresh_preparation" }),
			);
			git(f.workdir, "config", "user.name", "Test");
			git(f.workdir, "config", "user.email", "test@example.invalid");
			writeFileSync(join(f.workdir, "tracked"), "committed turn work");
			git(f.workdir, "commit", "-am", "turn commit");
			const turnHead = git(f.workdir, "rev-parse", "HEAD");
			writeFileSync(join(f.workdir, "dirty"), "uncommitted turn work");
			f.body.start.mockClear();
			expect(await f.preflight({ originalPreflight: first! })).toMatchObject({
				startSha: first!.startSha,
				authoritySource: "observed_marker",
			});
			expect(f.body.start.mock.calls.map(([input]) => input.mode)).toEqual([
				"shared",
			]);
			expect(git(f.workdir, "rev-parse", "HEAD")).toBe(turnHead);
			expect(readFileSync(join(f.workdir, "dirty"), "utf8")).toBe(
				"uncommitted turn work",
			);
		}));
	it("refuses a native prepared-base mismatch without exclusive mutation", () =>
		fixture(async (f) => {
			await f.preflight();
			git(f.workdir, "config", "tedix.preparedStartSha", "a".repeat(40));
			f.body.start.mockClear();
			await expect(f.preflight()).rejects.toThrow("prepared base");
			expect(f.body.start.mock.calls.map(([input]) => input.mode)).toEqual([
				"shared",
			]);
		}));
	it("rechecks a concurrent refused claim after releasing shared observation", () =>
		fixture(async (f) => {
			const start = f.body.start.getMockImplementation()!;
			const claim = {
				at: new Date().toISOString(),
				branch: "main",
				workdir: f.workdir,
				turnKey: "turn-1",
				outcome: "refused",
				reason: "another preflight did not finish",
			};
			f.body.start.mockImplementationOnce(async (input) => {
				expect(input.mode).toBe("shared");
				const result = await start(input);
				writeFileSync(f.preflightMarker, JSON.stringify(claim));
				return result;
			});
			writeFileSync(join(f.workdir, "tracked"), "must survive");
			expect(await f.preflight()).toMatchObject({
				outcome: "refused",
				reason: claim.reason,
				authoritySource: "observed_marker",
			});
			expect(readFileSync(join(f.workdir, "tracked"), "utf8")).toBe(
				"must survive",
			);
		}));

	it("requires a replacement checkout before restoring the original base", () =>
		fixture(async (f) => {
			const original = await f.preflight();
			f.advanceOrigin();
			rmSync(f.workdir, { recursive: true });
			await expect(
				f.preflight({ originalPreflight: original! }),
			).rejects.toThrow();
			git(f.root, "clone", f.origin, f.workdir);
			expect(await f.preflight({ originalPreflight: original! })).toMatchObject(
				{
					authoritySource: "restored_authority",
				},
			);
			expect(git(f.workdir, "rev-parse", "HEAD")).toBe(original!.startSha);
		}));
});
