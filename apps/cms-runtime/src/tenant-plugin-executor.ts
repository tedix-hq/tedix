import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { exports as workerExports, WorkerEntrypoint } from "cloudflare:workers";
import { withDynamicWorkerLoaderDiagnostics } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { generatePluginWrapper } from "@emdash-cms/cloudflare/sandbox";
import {
	createSandboxRouteError,
	getSandboxRouteErrorEnvelope,
	pluginManifestSchema,
	type PluginManifest,
	type SerializedRequest,
} from "emdash";
import type {
	PluginInvocationScope,
	PluginKvBridgeStub,
} from "./tenant-plugin-kv-validation";
import {
	assertSupportedManifest,
	isContentNotification,
	MAX_PLUGIN_CODE_BYTES,
} from "./tenant-plugin-manifest";
import {
	encodeValue,
	SLUG_PATTERN,
	validateScope,
	type PluginDatabaseEnv,
	type PluginDbStub,
	type TenantPluginScope,
} from "./tenant-plugin-scope";
import { withSharedCmsRestorePermit } from "./tenant-restore-fence";

/** The parent owns the loader; it is never forwarded to a tenant or plugin Worker. */
interface PluginHostEnv extends PluginDatabaseEnv {
	LOADER: WorkerLoader;
}

export interface TenantPluginHostScope {
	/** These are pinned by the parent tenant loader, never accepted from RPC arguments. */
	tenantSlug: string;
	siteId: string;
	restoreEpoch: number;
	bucketName: string;
	accountId: string;
	r2Token: string;
}

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9_-]{0,127}$/;
const PLUGIN_VERSION_PATTERN = /^[a-z0-9][a-z0-9._+-]*$/i;
const MAX_PLUGIN_MANIFEST_BYTES = 64 * 1024;
const MAX_INVOCATION_WALL_MS = 30_000;

/** Content access grants notification payloads, not host content APIs or actor data. */
function notificationEvent(hookName: string, input: unknown): unknown {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error("Invalid content notification");
	}
	const content: unknown = Reflect.get(input, "content");
	const collection: unknown = Reflect.get(input, "collection");
	const isNew: unknown = Reflect.get(input, "isNew");
	if (
		!content ||
		typeof content !== "object" ||
		Array.isArray(content) ||
		typeof collection !== "string" ||
		!collection ||
		collection.length > 63 ||
		(hookName === "content:afterSave" && typeof isNew !== "boolean")
	) {
		throw new Error("Invalid content notification");
	}
	// Project and detach the event before crossing into untrusted plugin code.
	return JSON.parse(
		encodeValue({
			content,
			collection,
			...(hookName === "content:afterSave" ? { isNew } : {}),
		}),
	) as unknown;
}

/**
 * Loopback RPC available only to the matching tenant isolate. The plugin Worker
 * gets a narrower KV bridge, never this entrypoint or the parent Loader.
 */
export class TenantPluginHost extends WorkerEntrypoint<
	PluginHostEnv,
	TenantPluginHostScope
> {
	/** A side-effect-free policy check used before Emdash persists a registry bundle. */
	validateBundle(manifestInput: unknown, code: string): PluginHostResult {
		try {
			const parsed = pluginManifestSchema.safeParse(manifestInput);
			if (!parsed.success) throw new Error("Invalid sandbox plugin manifest");
			assertSupportedManifest(
				parsed.data as unknown as PluginManifest,
				code,
				manifestInput,
			);
			return { ok: true, value: null };
		} catch (error) {
			return hostFailure(error);
		}
	}

	private async activePlugin(
		pluginId: string,
		pluginVersion: string,
	): Promise<{
		scope: TenantPluginScope;
		manifest: PluginManifest;
		code: string;
	}> {
		const { tenantSlug, siteId, restoreEpoch, bucketName, accountId, r2Token } =
			this.ctx.props;
		if (
			!SLUG_PATTERN.test(tenantSlug) ||
			!siteId ||
			!Number.isSafeInteger(restoreEpoch) ||
			restoreEpoch < 0 ||
			!bucketName ||
			!accountId ||
			!r2Token ||
			typeof pluginId !== "string" ||
			!PLUGIN_ID_PATTERN.test(pluginId) ||
			typeof pluginVersion !== "string" ||
			!PLUGIN_VERSION_PATTERN.test(pluginVersion) ||
			pluginVersion.includes("..")
		) {
			throw new Error("Invalid plugin tenant scope");
		}
		const db = durableObjectStubByName(
			this.env.DB_DO,
			this.env,
			tenantSlug,
		) as unknown as PluginDbStub;
		const result = await db.query(
			"SELECT version, status, source FROM _plugin_state WHERE plugin_id = ?",
			[pluginId],
		);
		const row = result.rows[0];
		if (
			row?.version !== pluginVersion ||
			row.status !== "active" ||
			row.source !== "registry"
		) {
			throw new Error("Plugin is not active for this tenant and version");
		}
		const factories = workerExports as unknown as {
			TenantR2(options: {
				props: {
					bucketName: string;
					accountId: string;
					token: string;
					siteId: string;
					slug: string;
					restoreEpoch: number;
				};
			}): {
				get(key: string): Promise<{
					body: ReadableStream<Uint8Array>;
					size: number;
				} | null>;
			};
		};
		const r2 = factories.TenantR2({
			props: {
				bucketName,
				accountId,
				token: r2Token,
				siteId,
				slug: tenantSlug,
				restoreEpoch,
			},
		});
		const prefix = `registry/${pluginId}/${pluginVersion}`;
		const [manifestObject, codeObject] = await Promise.all([
			r2.get(`${prefix}/manifest.json`),
			r2.get(`${prefix}/backend.js`),
		]);
		if (
			!manifestObject ||
			!codeObject ||
			manifestObject.size > MAX_PLUGIN_MANIFEST_BYTES ||
			codeObject.size > MAX_PLUGIN_CODE_BYTES
		) {
			throw new Error("Canonical plugin bundle is unavailable or too large");
		}
		const manifestText = await new Response(manifestObject.body).text();
		const code = await new Response(codeObject.body).text();
		if (
			new TextEncoder().encode(manifestText).byteLength >
				MAX_PLUGIN_MANIFEST_BYTES ||
			new TextEncoder().encode(code).byteLength > MAX_PLUGIN_CODE_BYTES
		) {
			throw new Error("Canonical plugin bundle is too large");
		}
		const manifestInput: unknown = JSON.parse(manifestText);
		const parsed = pluginManifestSchema.safeParse(manifestInput);
		if (!parsed.success) throw new Error("Invalid canonical plugin manifest");
		// The validated wire manifest is structurally narrower at its admin UI
		// fields; only the supported notification/KV subset may execute here.
		const manifest = parsed.data as unknown as PluginManifest;
		assertSupportedManifest(manifest, code, manifestInput);
		if (manifest.id !== pluginId || manifest.version !== pluginVersion) {
			throw new Error("Canonical plugin identity mismatch");
		}
		return {
			manifest,
			code,
			scope: {
				tenantSlug,
				siteId,
				restoreEpoch,
				pluginId,
				pluginVersion,
				// Native ctx.kv is plugin-owned storage, available without a manifest
				// capability. Scope is pinned from canonical active state above.
				grants: ["kv:read", "kv:write"],
			},
		};
	}

	async invokeHook(
		pluginId: string,
		pluginVersion: string,
		hookName: string,
		event: unknown,
	): Promise<PluginHostResult> {
		try {
			const { scope, manifest, code } = await this.activePlugin(
				pluginId,
				pluginVersion,
			);
			if (
				!manifest.hooks.some(
					(hook) => (typeof hook === "string" ? hook : hook.name) === hookName,
				)
			) {
				throw new Error("Plugin hook is not declared");
			}
			const notification = isContentNotification(hookName);
			const disclosedEvent = notification
				? notificationEvent(hookName, event)
				: event;
			const invoke = () =>
				invokeTenantSandboxedPlugin(
					this.env,
					scope,
					manifest,
					code,
					(entrypoint, invocationId) =>
						entrypoint.invokeHook(hookName, disclosedEvent, invocationId),
				);
			const value = notification
				? await withSharedCmsRestorePermit(
						this.env,
						{
							siteId: scope.siteId,
							slug: scope.tenantSlug,
							restoreEpoch: scope.restoreEpoch,
						},
						invoke,
					)
				: await invoke();
			// Notifications cannot change content or veto the completed operation.
			if (notification) return { ok: true, value: null };
			return { ok: true, value };
		} catch (error) {
			return hostFailure(error);
		}
	}

	async invokeRoute(
		pluginId: string,
		pluginVersion: string,
		routeName: string,
		input: unknown,
		request: SerializedRequest,
	): Promise<PluginHostResult> {
		try {
			const { scope, manifest, code } = await this.activePlugin(
				pluginId,
				pluginVersion,
			);
			if (
				!manifest.routes.some(
					(route) =>
						(typeof route === "string" ? route : route.name) === routeName,
				)
			) {
				throw new Error("Plugin route is not declared");
			}
			const result = await invokeTenantSandboxedPlugin(
				this.env,
				scope,
				manifest,
				code,
				(entrypoint, invocationId) =>
					entrypoint.invokeRoute(routeName, input, request, invocationId),
			);
			const envelope = getSandboxRouteErrorEnvelope(result);
			if (envelope) throw createSandboxRouteError(envelope.error.code);
			return { ok: true, value: result };
		} catch (error) {
			return hostFailure(error);
		}
	}
}

interface SandboxedEntrypoint {
	invokeHook(
		hookName: string,
		event: unknown,
		invocationId: string,
	): Promise<unknown>;
	invokeRoute(
		routeName: string,
		input: unknown,
		request: SerializedRequest,
		invocationId: string,
	): Promise<unknown>;
}

export type PluginHostResult =
	| { ok: true; value: unknown }
	| { ok: false; error: string; code?: string };

function hostFailure(error: unknown): PluginHostResult {
	const message =
		error instanceof Error ? error.message : "Plugin invocation failed";
	const code =
		error &&
		typeof error === "object" &&
		"code" in error &&
		typeof error.code === "string"
			? error.code
			: undefined;
	return { ok: false, error: message.slice(0, 500), ...(code ? { code } : {}) };
}

async function invokeTenantSandboxedPlugin(
	env: PluginHostEnv,
	scope: TenantPluginScope,
	manifest: PluginManifest,
	code: string,
	invoke: (
		entrypoint: SandboxedEntrypoint,
		invocationId: string,
	) => Promise<unknown>,
): Promise<unknown> {
	const wrapper = generatePluginWrapper(manifest);
	return invokeTenantPluginModules(
		env,
		scope,
		{
			"plugin.mjs": { js: wrapper },
			"sandbox-plugin.js": { js: code },
		},
		(entrypoint, invocationId) =>
			invoke(entrypoint as SandboxedEntrypoint, invocationId),
	);
}

const PLUGIN_ENTRYPOINT = `
import Plugin from "./plugin.mjs";
export default class extends Plugin {
  env = { BRIDGE: this.ctx.props.bridge };
}
`;

async function invokeTenantPluginModules<T>(
	env: PluginHostEnv,
	scope: TenantPluginScope,
	modules: Record<string, { js: string }>,
	invoke: (entrypoint: unknown, invocationId: string) => Promise<T>,
): Promise<T> {
	validateScope(scope);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			JSON.stringify([
				scope.siteId,
				scope.tenantSlug,
				scope.restoreEpoch,
				scope.pluginId,
				scope.pluginVersion,
				scope.grants,
				PLUGIN_ENTRYPOINT,
				modules,
			]),
		),
	);
	const codeHash = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const worker = withDynamicWorkerLoaderDiagnostics(env.LOADER, {
		surface: "cms_tenant_plugin",
		reason: "cms_tenant_plugin_invocation",
	}).get(`cms-plugin:${scope.siteId}:${codeHash}`, () => ({
		compatibilityDate: "2026-05-14",
		compatibilityFlags: ["disallow_importable_env"],
		mainModule: "entrypoint.mjs",
		modules: { ...modules, "entrypoint.mjs": { js: PLUGIN_ENTRYPOINT } },
		globalOutbound: null,
		limits: { cpuMs: 50, subRequests: 10 },
	}));
	const factories = workerExports as unknown as {
		TenantPluginKvBridge(options: {
			props: PluginInvocationScope;
		}): PluginKvBridgeStub;
	};
	const invocationId = crypto.randomUUID();
	const bridge = factories.TenantPluginKvBridge({
		props: { ...scope, invocationId },
	});
	await bridge.kvBegin(invocationId);
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			invoke(
				worker.getEntrypoint(undefined, { props: { bridge } }),
				invocationId,
			),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error("Plugin invocation exceeded wall-time limit")),
					MAX_INVOCATION_WALL_MS,
				);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
		await bridge.kvEnd(invocationId);
	}
}
