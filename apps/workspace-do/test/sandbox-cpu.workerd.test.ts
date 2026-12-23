import { env } from "cloudflare:test";
import { expect, test } from "vite-plus/test";
import type { WorkspaceEnv } from "../src/env";
import {
	COMPATIBILITY_DATE,
	createLoaderSandbox,
	SANDBOX_CPU_MS,
	sandboxCpuError,
} from "../src/sandbox";

const testEnv = env as unknown as WorkspaceEnv;

// workerd does not enforce a CPU limit locally, so the exceeded case is a
// loader whose worker fails the way production does; the manifest check
// proves the limit is actually requested.
function loaderThat(
	manifests: WorkerLoaderWorkerCode[],
	load: (code: WorkerLoaderWorkerCode) => unknown,
): WorkerLoader {
	return {
		load(code: WorkerLoaderWorkerCode) {
			manifests.push(code);
			return load(code);
		},
		get: () => {
			throw new Error("unused");
		},
	} as unknown as WorkerLoader;
}

test("the sandbox asks the loader for a CPU limit and still runs normal code", async () => {
	const manifests: WorkerLoaderWorkerCode[] = [];
	const sandbox = createLoaderSandbox(
		loaderThat(manifests, (code) => testEnv.LOADER.load(code)),
		COMPATIBILITY_DATE,
	);
	const result = await sandbox.run({
		code: "export default async () => 6 * 7",
		env: {},
	});
	expect(result).toMatchObject({ ok: true, result: 42 });
	expect(manifests).toHaveLength(1);
	expect(manifests[0]?.limits).toEqual({ cpuMs: SANDBOX_CPU_MS });
});

test("code that exceeds the CPU limit comes back as a readable error, not a throw", async () => {
	const sandbox = createLoaderSandbox(
		loaderThat([], () => ({
			getEntrypoint: () => ({
				run: async () => {
					throw new Error("Worker exceeded CPU time limit.");
				},
			}),
		})),
		COMPATIBILITY_DATE,
	);
	const result = await sandbox.run({
		code: "export default async () => { for (;;) {} }",
		env: {},
	});
	expect(result).toMatchObject({
		ok: false,
		error: sandboxCpuError(SANDBOX_CPU_MS),
	});
	expect(result.error).toContain("processor time");
});
