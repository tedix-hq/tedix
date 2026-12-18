import type {
	NativeProcess as NativeProcess,
	NativeProcessStatus as ProcessStatus,
} from "@tedix/container-runtime/sandbox";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { describe, it, expect, vi } from "vite-plus/test";
import type { CmsJobClient } from "../sandbox";
import { registerPreviewTools } from "./tools-preview";
import type { SiteBuilderToolContext } from "./tools-shared";

function fixture(
	options: {
		state?: "running" | "exited" | "error";
		code?: number;
		timedOut?: boolean;
		signal?: number;
		stdout?: string;
		stderr?: string;
		missing?: boolean;
		truncated?: boolean;
	} = {},
) {
	const base = {
		id: "native-123",
		pid: 123,
		command: ["bun", "run", "build"] as const,
		startedAt: new Date(Date.now() - 1000).toISOString(),
	};
	let state: ProcessStatus =
		options.state === "error"
			? {
					...base,
					state: "error",
					error: { code: "SPAWN", message: "failed" },
					endedAt: new Date().toISOString(),
				}
			: options.state === "exited"
				? {
						...base,
						state: "exited",
						exit: {
							code: options.code ?? 0,
							timedOut: options.timedOut ?? false,
							signal: options.signal,
						},
						endedAt: new Date().toISOString(),
					}
				: { ...base, state: "running" };
	const kill = vi.fn(async () => {
		state = {
			...base,
			state: "exited",
			exit: { code: 143, signal: 15, timedOut: false },
			endedAt: new Date().toISOString(),
		};
	});
	const logSnapshot = vi.fn(async () => ({
		stdout: options.stdout ?? "",
		stderr: options.stderr ?? "",
		truncated: options.truncated ?? false,
	}));
	const waitForPort = vi.fn(async () => {});
	const process = {
		id: base.id,
		pid: 123,
		status: async () => state,
		logSnapshot,
		kill,
		waitForPort,
		waitForExit: async () => ({ code: 143, signal: 15, timedOut: false }),
	} as unknown as NativeProcess;
	let mapped = !options.missing;
	const launchCmsJob = vi.fn(async (..._args: unknown[]) => {
		mapped = true;
		return process.id;
	});
	const sandbox = {
		getCmsJobId: async () => (mapped ? process.id : null),
		getProcess: async () => process,
		launchCmsJob,
	} satisfies CmsJobClient;
	return { sandbox, process, kill, logSnapshot, waitForPort, launchCmsJob };
}
import {
	startCmsPreviewExec,
	readCmsPreviewExecStatus,
	cancelCmsPreviewExec,
} from "./preview-exec-runner";
describe("CMS native preview command", () => {
	it("uses explicit shell argv and lifetime timeout", async () => {
		const f = fixture();
		await startCmsPreviewExec(f.sandbox, {
			jobId: "one",
			command: "printf ok",
			timeoutMs: 3000,
		});
		expect(f.launchCmsJob).toHaveBeenCalledWith(
			"preview-exec:one",
			["bash", "-lc", "printf ok"],
			{ cwd: "/workspace", timeout: 3000 },
			false,
		);
	});
	it("keeps running work running despite an expired local observation threshold", async () => {
		const f = fixture();
		expect(
			(await readCmsPreviewExecStatus(f.sandbox, "one", { timeoutMs: 1 }))
				.running,
		).toBe(true);
		expect(f.kill).not.toHaveBeenCalled();
	});
	it.each([
		[124, false, "failed"],
		[124, true, "timeout"],
		[0, false, "complete"],
	] as const)(
		"classifies exit %s with native timeout %s",
		async (code, timedOut, status) => {
			const f = fixture({ state: "exited", code, timedOut });
			expect((await readCmsPreviewExecStatus(f.sandbox, "one")).status).toBe(
				status,
			);
		},
	);
	it("keeps at most 16 KiB per tail for 2 MiB lines", async () => {
		const stdout = `${"x".repeat(2 * 1024 * 1024 - 3)}out`;
		const stderr = `y${"🌱".repeat((2 * 1024 * 1024) / 4 - 1)}err`;
		const f = fixture({ state: "exited", stdout, stderr });
		const snapshot = await readCmsPreviewExecStatus(f.sandbox, "one");
		const expectedStderr = `${"🌱".repeat(4095)}err`;
		expect(snapshot.stdoutTail).toBe(stdout.slice(-(16 * 1024)));
		expect(snapshot.stderrTail).toBe(expectedStderr);
		expect(snapshot.logTail).toBe(expectedStderr);
	});
	it("still keeps only the last 120 lines below the byte limit", async () => {
		const f = fixture({
			stdout: `first\n${"next\n".repeat(119)}`,
			stderr: "last",
		});
		const snapshot = await readCmsPreviewExecStatus(f.sandbox, "one");
		expect(snapshot.logTail).toBe(`${"next\n".repeat(118)}\nlast`);
	});
	it("cancels through the handle", async () => {
		const f = fixture();
		expect((await cancelCmsPreviewExec(f.sandbox, "one")).status).toBe(
			"cancelled",
		);
		expect(f.kill).toHaveBeenCalledOnce();
	});
	it.each(["theme_preview_exec_status", "theme_preview_exec_cancel"])(
		"%s returns a sandbox timeout when process status hangs",
		async (name) => {
			vi.useFakeTimers();
			try {
				const f = fixture();
				vi.spyOn(f.process, "status").mockReturnValue(new Promise(() => {}));
				const put = vi.fn();
				const server = createMcpServer({ name: "cms-preview", version: "1" });
				registerPreviewTools(server, {
					orgSlug: "test-site",
					sandbox: f.sandbox,
					storage: { get: async () => null, put },
				} as unknown as SiteBuilderToolContext);
				const response = mountMcp(
					server,
					new Request("https://cms.test/mcp", {
						method: "POST",
						headers: {
							Accept: "application/json, text/event-stream",
							"Content-Type": "application/json",
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 1,
							method: "tools/call",
							params: { name, arguments: { jobId: "one" } },
						}),
					}),
				);
				const result = response.then(async (res) => {
					const text = await res.text();
					const payload = res.headers
						.get("Content-Type")
						?.includes("text/event-stream")
						? text
								.split("\n")
								.find((line) => line.startsWith("data:"))
								?.slice(5)
						: text;
					return JSON.parse(payload ?? "null");
				});
				const onResult = vi.fn();
				void result.then(onResult);
				await vi.advanceTimersByTimeAsync(24_999);
				expect(f.process.status).toHaveBeenCalledOnce();
				expect(onResult).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				expect(await result).toMatchObject({
					result: {
						isError: true,
						content: [
							{
								type: "text",
								text: expect.stringContaining(
									`CMS sandbox operation timed out after 25000ms for org "test-site" during ${name}`,
								),
							},
						],
					},
				});
				expect(put).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);
	it("rejects an empty command before dispatch", async () => {
		const f = fixture();
		await expect(
			startCmsPreviewExec(f.sandbox, { command: " " }),
		).rejects.toThrow("required");
		expect(f.launchCmsJob).not.toHaveBeenCalled();
	});
});
