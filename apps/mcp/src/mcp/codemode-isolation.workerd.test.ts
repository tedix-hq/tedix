import { NATIVE_CATALOG_TOOLS } from "./native-catalog-tools";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { buildMcpServer } from "./server-factory";
import type { CachedAppData } from "./app-context-cache";
import { env } from "cloudflare:workers";
import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import { withModelAuthoredCodeIsolation } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { runStatelessCodeMode } from "@tedix/tedi-codemode-core/run-stateless-code";
import { describe, expect, it } from "vite-plus/test";
import { namespaceGlobalsPrelude } from "./codemode-execution";
import { createGatewayCodeModeExecutor } from "./codemode-worker";

// Exercise the same native SDK executor and hardened Loader used by this surface.
function executor() {
	return new DynamicWorkerExecutor({
		loader: withModelAuthoredCodeIsolation(
			(env as unknown as { LOADER: WorkerLoader }).LOADER,
		),
		timeout: 5000,
		globalOutbound: null,
	});
}
describe("Code Mode native isolation", () => {
	it.each([
		"const r = 1; return r",
		"return await Promise.resolve(1); // trailing comment",
		"async () => 1;",
	])("runs %s through the stateless sandbox", async (code) => {
		const result = await runStatelessCodeMode({
			code,
			executor: executor(),
			providers: [],
			timeoutMs: 5000,
		});
		expect(result.error).toBeUndefined();
		expect(result.result).toBe(1);
	});

	it("allows only explicitly wired RPC without platform secrets", async () => {
		const calls: unknown[] = [];
		const result = await executor().execute(
			"async () => ({ allowed: await scope.echo({ marker: 'named-rpc' }), ambientEnv: typeof env, token: typeof PLATFORM_SERVICE_TOKEN })",
			[
				{
					name: "scope",
					fns: {
						echo: async (...args) => {
							calls.push(args);
							return "named-rpc-ok";
						},
					},
				},
			],
		);
		expect(result.error).toBeUndefined();
		expect(result.result).toEqual({
			allowed: "named-rpc-ok",
			ambientEnv: "undefined",
			token: "undefined",
		});
		expect(calls).toEqual([[{ marker: "named-rpc" }]]);
	});
});
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
async function barrier(promise: Promise<void>) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("fictional RPC barrier timed out")),
					5000,
				);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
it("reuses the Worker identity while isolating organizations, callers and concurrent dispatch", async () => {
	const native = (env as unknown as { LOADER: WorkerLoader }).LOADER;
	const names: Array<string | null> = [];
	const manifests: WorkerLoaderWorkerCode[] = [];
	const loader: WorkerLoader = {
		get(name, factory) {
			names.push(name);
			return native.get(name, async () => {
				const manifest = await factory();
				manifests.push(manifest);
				return manifest;
			});
		},
		load() {
			throw new Error("expected a named gateway Worker");
		},
	};
	const code = `async () => {
		const marker = await scope.marker();
		const previous = globalThis.memo ?? null;
		globalThis.memo = marker;
		await scope.hold();
		console.log(marker);
		return { previous, dispatched: await globalThis["scope"].marker() };
	}`;
	const run = (
		organizationId: string,
		userId: string,
		marker: string,
		hold = async () => {},
	) =>
		createGatewayCodeModeExecutor(
			{ loader, timeout: 5000 },
			{
				organizationId,
				appId: "gateway",
				caller: { authType: "oauth", userId },
			},
		).execute(code, [
			{
				name: "scope",
				prelude: namespaceGlobalsPrelude(["scope"]),
				fns: { marker: async () => marker, hold },
			},
		]);

	const entered = deferred();
	const release = deferred();
	const first = run("org-a", "alice", "alpha", async () => {
		entered.resolve();
		await release.promise;
	});
	try {
		await barrier(entered.promise);
		expect(await run("org-a", "alice", "beta")).toMatchObject({
			result: { previous: "alpha", dispatched: "beta" },
			logs: ["beta"],
		});
		expect(await run("org-b", "alice", "other-org")).toMatchObject({
			result: { previous: null, dispatched: "other-org" },
			logs: ["other-org"],
		});
		expect(await run("org-a", "bob", "other-user")).toMatchObject({
			result: { previous: null, dispatched: "other-user" },
			logs: ["other-user"],
		});
	} finally {
		release.resolve();
		await first;
	}
	expect(await first).toMatchObject({
		result: { previous: null, dispatched: "alpha" },
		logs: ["alpha"],
	});
	expect(names[0]).toMatch(/^cm:[0-9a-f]{64}$/);
	expect(names[1]).toBe(names[0]);
	expect(new Set(names).size).toBe(3);
	expect(manifests).toHaveLength(3);
	for (const manifest of manifests) {
		expect(manifest.compatibilityFlags).toContain("disallow_importable_env");
		expect(manifest.globalOutbound).toBeNull();
		expect(manifest.env).toBeUndefined();
	}
});
