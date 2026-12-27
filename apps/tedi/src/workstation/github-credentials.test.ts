import { describe, expect, it, vi } from "vite-plus/test";
import type { WorkstationRuntimeBody } from "./computer-body";

vi.mock("@cloudflare/sandbox", () => ({
	ProcessWaitTimeoutError: class extends Error {},
}));

type TestBody = WorkstationRuntimeBody &
	Record<
		"nativeExec" | "nativeStatus" | "nativeStart" | "nativeKill" | "writeFile",
		ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>
	>;
vi.mock("./computer-body", async (importOriginal) => ({
	...(await importOriginal<typeof import("./computer-body")>()),
	workstationExec: (body: TestBody, ...args: unknown[]) =>
		body.nativeExec(...args),
	workstationStart: (body: TestBody, ...args: unknown[]) =>
		body.nativeStart(...args),
	workstationExecutionStatus: (body: TestBody, ...args: unknown[]) =>
		body.nativeStatus(...args),
	workstationKill: (body: TestBody, ...args: unknown[]) =>
		body.nativeKill(...args),
	workstationWriteFile: (body: TestBody, ...args: unknown[]) =>
		(body.writeFile as (...args: unknown[]) => unknown)(...args),
}));

import { probeGitHubCliCredentials } from "./github-credentials";

describe("probeGitHubCliCredentials", () => {
	it.each([
		[{ status: "valid", httpStatus: 200 }, "valid"],
		[{ status: "invalid", httpStatus: 401 }, "invalid"],
		[
			{
				status: "rate_limited",
				httpStatus: 429,
				responseHeaders: { "retry-after": "300" },
			},
			"rate_limited",
		],
	] as const)("returns the sanitized %s result", async (payload, status) => {
		const sandbox = {
			nativeExec: vi.fn().mockResolvedValue({
				exitCode: 0,
				stdout: JSON.stringify(payload),
				stderr: "",
			}),
		} as unknown as TestBody;

		await expect(
			probeGitHubCliCredentials(sandbox, "tedix/tedix"),
		).resolves.toMatchObject({
			status,
		});
		const command = String(sandbox.nativeExec.mock.calls[0]?.[0]);
		expect(command).toContain('"gh"');
		expect(command).toContain('"api"');
		expect(command).toContain("repos/tedix/tedix");
		expect(command).not.toContain("github-token");
	});

	it.each([
		{ exitCode: 1, stdout: "", stderr: "failed" },
		{ exitCode: 0, stdout: "not json", stderr: "" },
		{ exitCode: 0, stdout: '{"status":"mystery"}', stderr: "" },
		{ exitCode: 0, stdout: '{"status":"valid"}', stderr: "", timedOut: true },
	])("fails closed without returning provider output: %j", async (result) => {
		const sandbox = {
			nativeExec: vi.fn().mockResolvedValue(result),
		} as unknown as TestBody;
		await expect(
			probeGitHubCliCredentials(sandbox, "tedix/tedix"),
		).resolves.toEqual({
			status: "unavailable",
		});
	});
});
