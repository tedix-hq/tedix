import {
	APP_RUNTIME_ENTRY,
	APP_RUNTIME_SERVER_MODULE,
	APP_SERVER_STORAGE_VALUE_LIMIT,
	type AppRuntimeFiles,
	type AppRuntimeOperation,
	type AppRuntimeRole,
} from "../schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { JsonValue } from "../schemas/common";
import { TEDIX_DELTA_MODULE_SOURCE } from "../generated/tedix-delta-module";
import {
	rewriteDeltaImports,
	rewriteServerTsImports,
	transpileAppModule,
} from "./app-ts-transpile";

/** True when a manifest describes an app that runs its own code. */
export function isAppRuntimeManifest(
	manifest: Pick<OsGadgetManifest, "entry"> | null | undefined,
): boolean {
	return manifest?.entry.trim() === APP_RUNTIME_ENTRY;
}

export interface AppRuntimeCodeIdParts {
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
	revision: number;
	/** Present for a chat draft; the draft runs under its own id and storage. */
	draftId?: string;
	/** Digest of the signed files, so a cached isolate never outlives its code. */
	codeDigest?: string;
}

/**
 * The identity a loaded program is cached under. The host asks the Worker
 * Loader for this id and the loader keeps one isolate per id, so the id has to
 * change whenever the code can: a new revision, a different draft or
 * different files.
 */
export function appRuntimeCodeId(parts: AppRuntimeCodeIdParts): string {
	const base = `${parts.organizationId}:${parts.workspaceId}:${parts.gadgetId}:r${parts.revision}`;
	const id = parts.draftId ? `${base}:draft:${parts.draftId}` : base;
	return parts.codeDigest ? `${id}:${parts.codeDigest}` : id;
}

/** Host-authenticated identity for one call, exposed as `env.CALLER` in App.
 * Method arguments are untrusted data. Apps must validate each method and use
 * this role to separate ordinary feedback from import, export and recovery.
 * A guest name is self-reported attribution, never an authenticated user.
 */
export interface AppRuntimeCallerContext {
	readonly principal: { readonly kind: string; readonly id: string };
	readonly actorUserId?: string;
	readonly role: AppRuntimeRole;
	readonly organizationId: string;
	readonly workspaceId: string;
	readonly gadgetId: string;
	readonly preview: boolean;
	readonly guest?: { readonly name: string; readonly selfReported: true };
}

export const APP_RUNTIME_DEFAULT_COMPATIBILITY_DATE = "2026-10-01";

/**
 * What one app call did, as the host sees it. `changed` covers the app's own
 * storage only; grants used by the call are counted by the host itself.
 */
export interface AppInvocationResult {
	value: unknown;
	changed: boolean;
	/** Console lines the call wrote. */
	logs: number;
}

/** The app host's answer to a call: the published app's own storage changed. */
export const APP_CALL_CHANGED_HEADER = "X-Tedix-App-Changed";
/** The app host's answer to a call: nothing changed, no grant used, no log line. */
export const APP_CALL_READ_ONLY_HEADER = "X-Tedix-App-Read-Only";

/** App file names cannot start with an underscore, so neither name can collide. */
const DELTA_MODULE_NAME = "__tedix_delta.js";
const INVOCATION_MODULE_NAME = "__tedix_invocation.js";
const INVOCATION_MODULE = `
import { DurableObject } from 'cloudflare:workers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { App } from './server.js';
const consoleContext = new AsyncLocalStorage();
for (const level of ['debug', 'log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...values) => {
    original(...values);
    const active = consoleContext.getStore();
    if (!active || active.sequence >= 200) return;
    active.sequence += 1;
    if (!active.sink) return;
    let message;
    try { message = JSON.stringify(values); } catch { message = values.map(String).join(' '); }
    // Console delivery cannot fail the app; the native tail remains the final record.
    try { active.ctx.waitUntil(active.sink.write(level, message.slice(0, 2000), Date.now(), active.sequence).catch(() => {})); } catch {}
  };
}
// Rows written on this connection, plus the size for what that count leaves
// out (deleteAll, DROP TABLE). Calls to one app run one at a time, so a
// difference across a call is that call's own.
const storageMark = ({ storage: { sql } }) =>
  sql.exec('SELECT total_changes() AS rows').one().rows + ':' + sql.databaseSize;
export class AppInvocation extends DurableObject {
  // Returns { value, changed, logs }. A call that throws after changing
  // storage says so through report, because an error carries no result.
  async invoke(method, args, capability, caller, traceToken, sink, report) {
    if (traceToken) console.info('__tedix_app_trace__', traceToken);
    const descriptor = Object.getOwnPropertyDescriptor(App.prototype, method);
    if (!descriptor || typeof descriptor.value !== 'function' || method === 'constructor')
      throw new Error('Unknown app method');
    const run = async () => {
      Object.freeze(caller.principal);
      if (caller.guest) Object.freeze(caller.guest);
      Object.freeze(caller);
      const app = new App(this.ctx, Object.freeze({ CONFIG: this.env.CONFIG, TEDIX: capability, CALLER: caller }));
      return await descriptor.value.apply(app, args);
    };
    const active = { sink, ctx: this.ctx, sequence: 0 };
    const before = storageMark(this.ctx);
    try {
      const value = await consoleContext.run(active, run);
      return { value, changed: storageMark(this.ctx) !== before, logs: active.sequence };
    } catch (error) {
      if (storageMark(this.ctx) !== before) await report.changed();
      throw error;
    }
  }
  // Host-owned storage view for the app's builders. These read and delete this
  // object's own key-value records; they never construct App or hand out a
  // capability, so no app code runs with the caller's authority.
  storageList(prefix, after, limit) {
    const options = { limit: limit + 1 };
    if (prefix) options.prefix = prefix;
    if (after) options.startAfter = after;
    const items = [];
    for (const [key, value] of this.ctx.storage.kv.list(options)) {
      let json;
      try { json = JSON.stringify(value); } catch {}
      if (typeof json !== 'string') items.push([key, null, 0]);
      else if (json.length > ${APP_SERVER_STORAGE_VALUE_LIMIT}) items.push([key, null, json.length]);
      else items.push([key, json, json.length]);
    }
    return items;
  }
  storageDelete(key) {
    return this.ctx.storage.kv.delete(key);
  }
}`;

interface AppRuntimeLoaderOptions<TTail> {
	compatibilityDate?: string;
	validation?: boolean;
	invocation?: { config: Record<string, JsonValue>; tails: TTail[] };
}

/**
 * What the host hands to the Worker Loader for one revision. JavaScript files
 * are executable modules; `.json` and `.txt` import as strings through explicit
 * text modules. Code that imports `tedix:delta` gets that module beside it.
 * Network access is never inherited.
 */
export function appRuntimeLoaderManifest<TTail = never>(
	files: AppRuntimeFiles,
	options: AppRuntimeLoaderOptions<TTail> = {},
) {
	const modules: Record<string, string | { text: string }> = {};
	const addCode = (path: string, compiled: string) => {
		const code = rewriteServerTsImports(compiled);
		modules[path] = rewriteDeltaImports(code, DELTA_MODULE_NAME);
		if (modules[path] !== code)
			modules[DELTA_MODULE_NAME] = TEDIX_DELTA_MODULE_SOURCE;
	};
	for (const [path, source] of Object.entries(files)) {
		if (path === "README.md" || path.endsWith(".tsx")) continue;
		if (path.endsWith(".js")) {
			addCode(path, source);
		} else if (path.endsWith(".ts")) {
			const jsPath = `${path.slice(0, -3)}.js`;
			if (!Object.hasOwn(files, jsPath)) {
				addCode(jsPath, transpileAppModule(path, source));
			}
		} else {
			modules[path] = { text: source };
		}
	}
	return {
		compatibilityDate:
			options.compatibilityDate ?? APP_RUNTIME_DEFAULT_COMPATIBILITY_DATE,
		// Agent-written code must never reach bindings ambiently.
		compatibilityFlags: ["disallow_importable_env", "nodejs_als"],
		mainModule: options.validation
			? "__tedix_validate.js"
			: options.invocation
				? INVOCATION_MODULE_NAME
				: APP_RUNTIME_SERVER_MODULE,
		modules: options.validation
			? {
					...modules,
					"__tedix_validate.js": `
import { App } from './server.js';
if (typeof App !== 'function' || !App.prototype || !/^class\\s/.test(Function.prototype.toString.call(App)))
 throw new Error('server.js:1:1: Export App must be a class');
export default { fetch() { return Response.json({ valid: true }); } };
`,
				}
			: options.invocation
				? { ...modules, [INVOCATION_MODULE_NAME]: INVOCATION_MODULE }
				: modules,
		env: { CONFIG: options.invocation?.config ?? {} },
		tails: options.invocation?.tails ?? [],
		// Always null: an app reaches the outside world only through capabilities.
		globalOutbound: null,
	};
}

export type AppRuntimeLoaderManifest<TTail = never> = ReturnType<
	typeof appRuntimeLoaderManifest<TTail>
>;

/**
 * Keep Loader calls at the same approved site as their sandbox policy.
 * `files` may be a loader that runs only when the isolate is not cached.
 */
export function loadAppRuntimeWorker<TWorker, TTail>(
	LOADER: {
		get(
			id: string,
			code: () => Promise<AppRuntimeLoaderManifest<TTail>>,
		): TWorker;
	},
	id: string,
	files: AppRuntimeFiles | (() => Promise<AppRuntimeFiles>),
	options: AppRuntimeLoaderOptions<TTail>,
): TWorker {
	return LOADER.get(id, async () => ({
		...appRuntimeLoaderManifest(
			typeof files === "function" ? await files() : files,
			options,
		),
		compatibilityFlags: ["disallow_importable_env", "nodejs_als"],
		globalOutbound: null,
	}));
}

/**
 * The one table that says what a role may ask the host for. A grant on the
 * manifest (`resourceGrants`) is necessary for anything that touches a
 * resource; the role decides how far that grant reaches. The matrix is data so
 * the UI, the API and the host all read the same answer.
 */
const ROLE_OPERATIONS: Record<AppRuntimeRole, readonly AppRuntimeOperation[]> =
	{
		owner: [
			"app.call",
			"outputs.read",
			"outputs.patch",
			"outputs.write",
			"connections.call",
			"skills.read",
			"skills.run",
			"work.read",
		],
		build: [
			"app.call",
			"outputs.read",
			"outputs.patch",
			"outputs.write",
			"connections.call",
			"skills.read",
			"skills.run",
			"work.read",
		],
		// A share-link visitor allowed to edit: `use`, plus saving the files
		// the app is granted. Never connected accounts or skill runs.
		edit: [
			"app.call",
			"outputs.read",
			"outputs.patch",
			"outputs.write",
			"skills.read",
			"work.read",
		],
		use: ["app.call", "outputs.read", "skills.read", "work.read"],
		viewer: [],
	};

/** Operations that need a matching slot grant on the manifest before the role is consulted. */
const GRANT_GATED: ReadonlySet<AppRuntimeOperation> = new Set([
	"outputs.read",
	"outputs.patch",
	"outputs.write",
	"connections.call",
	"skills.read",
	"skills.run",
	"work.read",
]);

export interface AppRuntimePermissionInput {
	role: AppRuntimeRole;
	operation: AppRuntimeOperation;
	/** Slots the manifest grants, with the operations each slot allows. */
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>;
	/** The slot the call names; required for grant-gated operations. */
	slot?: string;
}

export type AppRuntimePermission =
	| { allowed: true }
	| {
			allowed: false;
			reason: "role" | "no_grant" | "grant_operation" | "slot_required";
	  };

export function appRuntimePermission(
	input: AppRuntimePermissionInput,
): AppRuntimePermission {
	if (!appRuntimeOperationsForRole(input.role).includes(input.operation))
		return { allowed: false, reason: "role" };
	if (!GRANT_GATED.has(input.operation)) return { allowed: true };
	if (!input.slot) return { allowed: false, reason: "slot_required" };
	const grant = input.grants.find((candidate) => candidate.slot === input.slot);
	if (!grant) return { allowed: false, reason: "no_grant" };
	if (!grant.operations.includes(input.operation))
		return { allowed: false, reason: "grant_operation" };
	return { allowed: true };
}

/**
 * What a granted slot is bound to, as far as a guest is concerned. `output`
 * is a Tedix Output; `shareable` is true when it carries no data from
 * connected accounts (its access envelope names no sources). Anything else
 * bound to a slot (a connection, a skill) is `other`.
 */
export type AppRuntimeGuestSlot =
	| { kind: "output"; shareable: boolean }
	| { kind: "other" };

export type AppRuntimeGuestRefusal = {
	slot: string;
	reason: "connection_grant" | "unshared_output";
};

/**
 * Whether a guest (a `use` link, no Tedix account) may open an app. A guest
 * cannot be checked against any provider's access list, so an app that may
 * reach a connected account, or read an Output holding such data, is refused:
 * its own storage could hold what the connection returned to a builder. An
 * unbound slot is refused as well, so binding it later cannot widen a link.
 */
export function appRuntimeGuestRefusal(
	grants: ReadonlyArray<{ slot: string; operations: readonly string[] }>,
	slots: ReadonlyMap<string, AppRuntimeGuestSlot>,
): AppRuntimeGuestRefusal | null {
	for (const grant of grants) {
		const bound = slots.get(grant.slot);
		if (
			grant.operations.some(
				(operation) =>
					operation === "connections.call" ||
					operation === "skills.run" ||
					operation === "skills.read" ||
					operation === "work.read",
			) ||
			bound?.kind === "other"
		)
			return { slot: grant.slot, reason: "connection_grant" };
		if (!bound?.shareable)
			return { slot: grant.slot, reason: "unshared_output" };
	}
	return null;
}

/** The operations a role may use at all, for display and for capability minting. */
export function appRuntimeOperationsForRole(
	role: AppRuntimeRole,
): readonly AppRuntimeOperation[] {
	// Default deny: a name outside the matrix (including Object.prototype keys) has no operations.
	return Object.hasOwn(ROLE_OPERATIONS, role) ? ROLE_OPERATIONS[role] : [];
}

/** Total length of all files; the stored `code_length`. */
export function appRuntimeCodeLength(files: AppRuntimeFiles): number {
	return Object.values(files).reduce((sum, text) => sum + text.length, 0);
}

export async function appRuntimeCodeDigest(
	files: AppRuntimeFiles,
): Promise<string> {
	const canonical = JSON.stringify(
		Object.keys(files)
			.sort()
			.map((key) => [key, files[key]]),
	);
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(canonical),
	);
	return Array.from(new Uint8Array(bytes), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}
