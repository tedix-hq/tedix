import type {
	NativeProcess,
	NativeProcessStatus,
} from "@tedix/container-runtime/sandbox";
import { describe, it, expect, vi } from "vite-plus/test";
import type { CmsJobClient } from "../sandbox";
import {
	startCmsSandboxBuild,
	readCmsSandboxBuildStatus,
	cancelCmsSandboxBuild,
	runCmsSandboxBuildToCompletion,
} from "./build-runner";
import { CmsUnknownProcessOutcomeError } from "./cms-restore-permit";

const running = {
	state: "running",
	command: ["bun", "run", "build"],
	startedAt: "2026-01-01T00:00:00.000Z",
} satisfies NativeProcessStatus;

function exited(
	code: number,
	timedOut = false,
	signal?: number,
): NativeProcessStatus {
	return {
		...running,
		state: "exited",
		endedAt: "2026-01-01T00:00:01.000Z",
		exit: { code, timedOut, signal },
	};
}

function fixture({ stdout = "", truncated = false } = {}) {
	const process = {
		id: "native-123",
		status: vi.fn<NativeProcess["status"]>().mockResolvedValue(running),
		logSnapshot: async () => ({ stdout, stderr: "", truncated }),
		kill: vi.fn(async () => {
			process.status.mockResolvedValue(exited(143, false, 15));
		}),
		output: async () => {
			throw new Error("Build runner must read logs without waiting for exit");
		},
		waitForPort: async () => {},
		waitForExit: async () => {},
	} satisfies NativeProcess;
	const sandbox = {
		getCmsJobId: vi
			.fn<CmsJobClient["getCmsJobId"]>()
			.mockResolvedValue(process.id),
		getProcess: vi.fn<CmsJobClient["getProcess"]>().mockResolvedValue(process),
		launchCmsJob: vi
			.fn<CmsJobClient["launchCmsJob"]>()
			.mockResolvedValue(process.id),
	} satisfies CmsJobClient;
	return { sandbox, process };
}

describe("CMS native build processes", () => {
	it("launches argv with only public build env and the lifetime limit", async () => {
		const { sandbox } = fixture();
		await startCmsSandboxBuild(sandbox, {
			jobId: "build-1",
			orgSlug: "acme",
			publicSiteUrl: "https://www.acme.example",
			publicPathPrefix: "/journal",
			privacyBannerEnabled: true,
		});
		expect(sandbox.launchCmsJob).toHaveBeenCalledWith(
			"build:build-1",
			["bun", "run", "build"],
			{
				cwd: "/workspace",
				env: {
					ORG_SLUG: "acme",
					PRIVACY_BANNER_ENABLED: "true",
					PUBLIC_SITE_URL: "https://www.acme.example",
					PUBLIC_PATH_PREFIX: "/journal",
				},
				timeout: 480000,
			},
			false,
		);
	});
	it("rejects missing or unsafe tenant public build routes before launch", async () => {
		const { sandbox } = fixture();
		for (const options of [
			{ orgSlug: "acme" },
			{ orgSlug: "acme", publicSiteUrl: "http://acme.example" },
			{ orgSlug: "acme", publicSiteUrl: "https://acme.example/path" },
			{
				orgSlug: "acme",
				publicSiteUrl: "https://acme.example",
				publicPathPrefix: "/../other",
			},
		]) {
			await expect(startCmsSandboxBuild(sandbox, options)).rejects.toThrow();
		}
		expect(sandbox.launchCmsJob).not.toHaveBeenCalled();
	});
	it("does not retain a process fence for deterministic prelaunch validation", async () => {
		const { sandbox } = fixture();
		const invalid = await runCmsSandboxBuildToCompletion(sandbox, {
			jobId: "invalid job id",
		}).catch((error: unknown) => error);
		expect(invalid).toBeInstanceOf(Error);
		expect(invalid).not.toBeInstanceOf(CmsUnknownProcessOutcomeError);
		expect(sandbox.launchCmsJob).not.toHaveBeenCalled();
	});

	it.each([
		[false, "failed"],
		[true, "timeout"],
	] as const)(
		"classifies exit 124 with timedOut=%s as %s",
		async (timedOut, expected) => {
			const { sandbox, process } = fixture();
			process.status.mockResolvedValue(exited(124, timedOut));
			expect(await readCmsSandboxBuildStatus(sandbox, "one")).toMatchObject({
				status: expected,
			});
		},
	);
	it("observes a running build with a completion marker and truncated logs without killing it", async () => {
		const { sandbox, process } = fixture({
			stdout: "[build] Complete!",
			truncated: true,
		});
		expect(
			await readCmsSandboxBuildStatus(sandbox, "one", { buildTimeoutMs: 1 }),
		).toMatchObject({
			status: "running",
			exitCode: null,
			successMarkerDetected: true,
			logTail: expect.stringContaining("Earlier process output truncated"),
		});
		expect(process.kill).not.toHaveBeenCalled();
	});
	it("keeps explicit cancellation terminal after an Astro completion marker", async () => {
		const { sandbox, process } = fixture({ stdout: "[build] Complete!" });
		expect(await cancelCmsSandboxBuild(sandbox, "one")).toMatchObject({
			status: "cancelled",
			cancelled: true,
		});
		expect(process.kill).toHaveBeenCalledOnce();
		expect((await readCmsSandboxBuildStatus(sandbox, "one")).status).toBe(
			"cancelled",
		);
	});
	it("owner completion preserves a natural nonzero exit after a completion marker", async () => {
		const { sandbox, process } = fixture({ stdout: "[build] Complete!" });
		process.status
			.mockResolvedValueOnce(running)
			.mockResolvedValueOnce(running)
			.mockResolvedValue(exited(1));
		expect(
			await runCmsSandboxBuildToCompletion(sandbox, {
				jobId: "one",
				pollMs: 0,
			}),
		).toMatchObject({
			status: "failed",
			exitCode: 1,
			successMarkerDetected: true,
		});
		expect(process.kill).not.toHaveBeenCalled();
	});

	it("keeps the process fenced when the observation window expires", async () => {
		vi.useFakeTimers();
		try {
			const { sandbox, process } = fixture();
			const observation = runCmsSandboxBuildToCompletion(sandbox, {
				jobId: "one",
				buildTimeoutMs: 1,
				pollMs: 1000,
			});
			const failure = expect(observation).rejects.toBeInstanceOf(
				CmsUnknownProcessOutcomeError,
			);
			await vi.advanceTimersByTimeAsync(15_000);
			await failure;
			expect(process.kill).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
	it.each(["process lookup", "status observation"])(
		"keeps a launched process fenced when %s fails",
		async (phase) => {
			const { sandbox, process } = fixture();
			const error = new Error("Sandbox control unavailable");
			if (phase === "process lookup") {
				sandbox.getProcess.mockRejectedValue(error);
			} else {
				process.status.mockResolvedValueOnce(running).mockRejectedValue(error);
			}
			await expect(
				runCmsSandboxBuildToCompletion(sandbox, { jobId: "one", pollMs: 1 }),
			).rejects.toBeInstanceOf(CmsUnknownProcessOutcomeError);
			expect(sandbox.launchCmsJob).toHaveBeenCalledOnce();
			expect(process.kill).not.toHaveBeenCalled();
		},
	);
	it("recovers from a failed status read and reports the native completion and duration", async () => {
		const { sandbox, process } = fixture();
		process.status
			.mockResolvedValueOnce(running)
			.mockRejectedValueOnce(
				new Error("Container service had an internal error"),
			)
			.mockResolvedValue(exited(0));
		expect(
			await runCmsSandboxBuildToCompletion(sandbox, {
				jobId: "one",
				pollMs: 1,
			}),
		).toMatchObject({ status: "complete", durationMs: 1000 });
		expect(sandbox.launchCmsJob).toHaveBeenCalledOnce();
		expect(process.kill).not.toHaveBeenCalled();
	});
	it.each(["launch", "status"])(
		"bounds an unresponsive %s control RPC without killing native work",
		async (phase) => {
			vi.useFakeTimers();
			try {
				const { sandbox, process } = fixture();
				const pending = new Promise<never>(() => {});
				if (phase === "launch") {
					sandbox.launchCmsJob.mockReturnValue(pending);
				} else {
					sandbox.getCmsJobId.mockReturnValue(pending);
				}
				const observation = runCmsSandboxBuildToCompletion(sandbox, {
					jobId: "one",
				});
				const failure = expect(observation).rejects.toBeInstanceOf(
					CmsUnknownProcessOutcomeError,
				);
				await vi.advanceTimersByTimeAsync(5 * 60_000);
				await failure;
				expect(process.kill).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);
});
