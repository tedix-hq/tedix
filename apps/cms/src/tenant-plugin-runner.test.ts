import { beforeEach, expect, test, vi } from "vite-plus/test";
import type {
	PluginManifest,
	SerializedRequest,
} from "../templates/tedix/node_modules/emdash";
import { POST } from "emdash/internal/routes/api/plugins/_pluginId_/_...path_";
import { EmDashRuntime } from "emdash/internal/plugin-test-runtime";

vi.mock("virtual:emdash/build", () => ({ devServer: false }));
vi.mock("virtual:emdash/config", () => ({ default: {} }));

// Emdash source is stricter than this app's tsc settings allow; load it by
// runtime specifier so the type-check stays on Tedix code.
type FinalizeOptions = Record<string, unknown>;
const installFinalization =
	"../node_modules/emdash/src/plugins/install-finalization";
const { finalizePluginInstall, finalizePluginUpdate } = (await import(
	/* @vite-ignore */ installFinalization
)) as {
	finalizePluginInstall(options: FinalizeOptions): Promise<unknown>;
	finalizePluginUpdate(options: FinalizeOptions): Promise<unknown>;
};

const binding = vi.hoisted(() => ({
	current: {
		validateBundle: vi.fn(),
		invokeHook: vi.fn(),
		invokeRoute: vi.fn(),
	} as
		| {
				validateBundle: ReturnType<typeof vi.fn>;
				invokeHook: ReturnType<typeof vi.fn>;
				invokeRoute: ReturnType<typeof vi.fn>;
		  }
		| undefined,
}));

vi.mock("cloudflare:workers", () => ({
	env: {
		get PLUGIN_HOST() {
			return binding.current;
		},
	},
}));

import { createSandboxRunner } from "../templates/tedix/src/lib/tenant-plugin-runner";

const manifest: PluginManifest = {
	id: "kv-canary",
	version: "1.0.0",
	capabilities: [],
	allowedHosts: [],
	storage: {},
	hooks: ["plugin:install"],
	routes: ["read"],
	admin: {},
};
const request: SerializedRequest = {
	url: "https://site.test/_emdash/api/plugins/kv-canary/read",
	method: "POST",
	headers: {},
	meta: { ip: null, userAgent: null, referer: null, geo: null },
};

beforeEach(() => {
	binding.current = {
		validateBundle: vi.fn().mockResolvedValue({ ok: true, value: null }),
		invokeHook: vi.fn().mockResolvedValue({ ok: true, value: null }),
		invokeRoute: vi.fn().mockResolvedValue({ ok: true, value: null }),
	};
});

test("does not load a bundle the parent rejects", async () => {
	const runner = createSandboxRunner({ db: {} as never });
	binding.current?.validateBundle.mockResolvedValueOnce({
		ok: false,
		error: "Bundle rejected",
	});
	await expect(runner.load(manifest, "bytes")).rejects.toThrow();
	expect(binding.current?.validateBundle).toHaveBeenCalledWith(
		manifest,
		"bytes",
	);
});

test("disabled and terminated handles cannot call the parent host", async () => {
	const runner = createSandboxRunner({ db: {} as never });
	const instance = await runner.load(manifest, "bytes");
	instance.setActive?.(false);
	await expect(instance.invokeHook("plugin:install", {})).rejects.toThrow();
	expect(binding.current?.invokeHook).not.toHaveBeenCalled();

	instance.setActive?.(true);
	await runner.terminateAll();
	await expect(instance.invokeRoute("read", {}, request)).rejects.toThrow();
	expect(binding.current?.invokeRoute).not.toHaveBeenCalled();
});

test("rejects invocations denied by the parent or made after the binding disappears", async () => {
	const runner = createSandboxRunner({ db: {} as never });
	const instance = await runner.load(manifest, "bytes");
	binding.current?.invokeRoute.mockResolvedValueOnce({
		ok: false,
		error: "Invocation denied",
	});
	await expect(instance.invokeRoute("read", {}, request)).rejects.toThrow();

	const invokeHook = binding.current?.invokeHook;
	binding.current = undefined;
	await expect(instance.invokeHook("plugin:install", {})).rejects.toThrow();
	expect(invokeHook).not.toHaveBeenCalled();
});

test("the native Emdash private route authenticates before invoking the tenant host", async () => {
	const instance = await createSandboxRunner({ db: {} as never }).load(
		manifest,
		"bytes",
	);
	const runtime = {
		getPluginRouteMeta: () => ({
			public: false,
			permission: "plugins:manage",
			methods: ["POST"],
		}),
		handlePluginApiRoute: async () => ({
			success: true,
			data: await instance.invokeRoute("read", {}, request),
		}),
	};
	const call = (user?: { id: string; role: number }) =>
		POST({
			params: { pluginId: "kv-canary", path: "read" },
			request: new Request(request.url, {
				method: "POST",
				headers: { "X-EmDash-Request": "1" },
			}),
			locals: { emdash: runtime, user },
		} as never);
	const denied = await call();
	expect(denied.status).toBe(401);
	expect(binding.current?.invokeRoute).not.toHaveBeenCalled();
	const allowed = await call({ id: "owner", role: 50 });
	expect(allowed.status).toBe(200);
	expect(binding.current?.invokeRoute).toHaveBeenCalledExactlyOnceWith(
		manifest.id,
		manifest.version,
		"read",
		{},
		request,
	);
});

test.each([
	["install", finalizePluginInstall, undefined],
	["update", finalizePluginUpdate, "1.0.0"],
] as const)(
	"a missing registry bundle rolls back %s before lifecycle runs",
	async (_operation, finalize, previousVersion) => {
		let persistedVersion: string | undefined = "2.0.0";
		let runtimeVersion: string | undefined = "2.0.0";
		const missingBundle = new Error("Registry bundle unavailable");
		const lifecycle = vi.fn();
		const rollbackLifecycle = vi.fn(async () => {
			expect(runtimeVersion).toBe(previousVersion);
		});
		await expect(
			finalize({
				pluginId: manifest.id,
				syncRuntime: async () => {
					if (persistedVersion === "2.0.0") throw missingBundle;
					runtimeVersion = persistedVersion;
				},
				runLifecycle: lifecycle,
				rollback: async () => {
					persistedVersion = previousVersion;
					return { success: true, data: null };
				},
				runRollbackLifecycle: rollbackLifecycle,
			}),
		).rejects.toBe(missingBundle);
		expect(runtimeVersion).toBe(previousVersion);
		expect(lifecycle).not.toHaveBeenCalled();
		if (previousVersion) expect(rollbackLifecycle).toHaveBeenCalledOnce();
	},
);

test.each([
	["install", finalizePluginInstall, []],
	["update", finalizePluginUpdate, [{ success: false, pluginId: manifest.id }]],
] as const)(
	"%s rolls back when the required lifecycle hook does not succeed",
	async (_operation, finalize, hookResults) => {
		const rollback = vi.fn(async () => ({ success: true, data: null }));
		await expect(
			finalize({
				pluginId: manifest.id,
				requireLifecycleHook: true,
				syncRuntime: async () => {},
				runLifecycle: async () => hookResults,
				rollback,
				runRollbackLifecycle: async () => {},
			}),
		).rejects.toThrow();
		expect(rollback).toHaveBeenCalledOnce();
	},
);

test("registry finalization accepts one successful install hook result", async () => {
	const rollback = vi.fn();
	await finalizePluginInstall({
		pluginId: "kv-canary",
		requireLifecycleHook: true,
		syncRuntime: async () => {},
		runLifecycle: async () => [
			{ success: true, pluginId: "kv-canary", duration: 1 },
		],
		rollback,
	});
	expect(rollback).not.toHaveBeenCalled();
});

test("registry reconciliation exposes snapshot load failures to mutation rollback", async () => {
	const error = new Error("Plugin bundle unavailable: kv-canary@2.0.0");
	const runtime = {
		config: { registry: {} },
		syncPluginState: async () => {},
		pluginStateSnapshot: {
			states: [{ pluginId: "kv-canary", source: "registry", status: "active" }],
		},
		pluginRefreshFailures: new Map([["kv-canary", { error }]]),
	};
	await expect(
		Reflect.apply(EmDashRuntime.prototype.syncRegistryPlugins, runtime, []),
	).rejects.toBe(error);
});
