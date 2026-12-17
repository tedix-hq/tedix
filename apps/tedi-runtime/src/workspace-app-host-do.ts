import { DurableObject, WorkerEntrypoint, RpcTarget } from "cloudflare:workers";
import {
	APP_SESSION_TTL_SECONDS,
	verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import {
	AppRuntimeArgumentsSchema,
	AppRuntimeMethodSchema,
	AppRuntimeFilesSchema,
	APP_SERVER_STORAGE_VALUE_LIMIT,
	type AppRuntimeOperation,
	type AppServerStorageRecord,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	type AppRuntimeCallerContext,
	appRuntimeCodeDigest,
	appRuntimeCodeId,
	loadAppRuntimeWorker,
	appRuntimePermission,
} from "@tedix/api-contract/utils/app-runtime";
import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { withDynamicWorkerLoaderDiagnostics } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import {
	readWorkspaceAppOutput,
	type WorkspaceOutputRead,
} from "./workspace-app-output-read";

export interface WorkspaceAppHostEnv {
	LOADER: WorkerLoader;
	SECRETS_MASTER_KEY: string;
	API_SERVICE: Fetcher;
	DB: D1Database;
	WORKSPACE_APP_HOST: DurableObjectNamespace<WorkspaceAppHostDO>;
	/** Canonical output read on the workspace object; unbound keeps the API capability path. */
	WORKSPACE_OUTPUT_READ?: WorkspaceOutputRead;
}
type VerifiedSession = Awaited<ReturnType<typeof verifyWorkspaceAppSession>>;
type CapabilityProps = VerifiedSession & { token: string; callGrant?: string };
interface PendingAppTrace {
	tailId: string;
	callId?: string;
	traceTokens?: string[];
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
	revisionId: string;
	events: JsonValue[];
}

export class WorkspaceAppHostDO extends DurableObject<WorkspaceAppHostEnv> {
	#calls = new Map<string, Promise<unknown>>();
	/** Running app facets, least recently used first, with their calls in flight. */
	#running = new Map<string, number>();
	#roomWaiters: Array<() => void> = [];
	#flushing: Promise<void> | undefined;
	#tailVersion = 0;
	async closeDraft(input: {
		organizationId: string;
		workspaceId: string;
		gadgetId: string;
		proposalId: string;
		baseRevisionId: string;
		merged: boolean;
	}) {
		const scope = `${input.organizationId}:${input.workspaceId}`;
		const current = this.ctx.storage.kv.get<string>("scope");
		if (current && current !== scope)
			throw new Error("Workspace host scope mismatch");
		this.ctx.storage.kv.put("scope", scope);
		const name = `app:${input.gadgetId}:draft:${input.proposalId}`;
		// Fence queued calls and retained signed sessions before deleting storage.
		this.ctx.storage.kv.put(`closed:${name}`, true);
		this.ctx.facets.delete(name);
		this.ctx.storage.kv.delete(`code:${name}`);
		if (input.merged) {
			this.ctx.storage.kv.put(
				`retired:${input.gadgetId}:${input.baseRevisionId}`,
				true,
			);
			this.ctx.facets.abort(
				`app:${input.gadgetId}`,
				new Error("App revision changed"),
			);
		}
		return { closed: true };
	}
	async recordTail(trace: PendingAppTrace) {
		if (
			this.ctx.storage.kv.get("scope") !==
			`${trace.organizationId}:${trace.workspaceId}`
		)
			throw new Error("Workspace trace scope mismatch");
		const { traceTokens, ...pending } = trace;
		if (traceTokens) {
			// Resolve only host-issued tokens; app console output cannot choose a receipt.
			const link = traceTokens
				.map((token) =>
					this.ctx.storage.kv.get<{
						callId: string;
						gadgetId: string;
						revisionId: string;
						expiresAt: number;
					}>(`app-call:${token}`),
				)
				.find(
					(entry) =>
						entry &&
						entry.gadgetId === trace.gadgetId &&
						entry.revisionId === trace.revisionId &&
						entry.expiresAt > Date.now(),
				);
			if (link) pending.callId = link.callId;
		}
		await this.ctx.storage.put(`app-tail:${trace.tailId}`, pending);
		for (const token of traceTokens ?? [])
			this.ctx.storage.kv.delete(`app-call:${token}`);
		this.#tailVersion += 1;
		await this.ctx.storage.setAlarm(Date.now() + 60000);
		this.ctx.waitUntil(this.#flushTails());
	}
	async alarm() {
		for (const [key, link] of this.ctx.storage.kv.list<{ expiresAt: number }>({
			prefix: "app-call:",
		})) {
			if (link.expiresAt <= Date.now()) this.ctx.storage.kv.delete(key);
		}
		// An alarm must read fresh rows after an in-flight delivery finishes.
		if (this.#flushing) await this.#flushing;
		await this.#flushTails();
		for (const [, link] of this.ctx.storage.kv.list<{ expiresAt: number }>({
			prefix: "app-call:",
		}))
			await this.#scheduleExpiry(link.expiresAt);
	}
	async #scheduleExpiry(expiresAt: number) {
		const alarm = await this.ctx.storage.getAlarm();
		if (alarm === null || alarm > expiresAt)
			await this.ctx.storage.setAlarm(expiresAt);
	}
	#flushTails(): Promise<void> {
		return (this.#flushing ??= (async () => {
			let version;
			do {
				version = this.#tailVersion;
				if (!(await this.#drainTails())) return;
			} while (version !== this.#tailVersion);
		})().finally(() => {
			this.#flushing = undefined;
		}));
	}
	async #drainTails() {
		const pending = await this.ctx.storage.list<PendingAppTrace>({
			prefix: "app-tail:",
			limit: 50,
		});
		for (const [key, trace] of pending) {
			try {
				await callRpc(["osAppRuntime", "recordTail"], trace, {
					apiUrl: "https://api",
					fetch: serviceBindingFetch(this.env.API_SERVICE),
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Org-Id": trace.organizationId,
					},
				});
				await this.ctx.storage.delete(key);
			} catch {
				await this.ctx.storage.setAlarm(Date.now() + 60000);
				return false;
			}
		}
		if (pending.size === 50)
			await this.ctx.storage.setAlarm(Date.now() + 60000);
		return true;
	}
	/**
	 * Cut live sessions after access fell: sessions issued to these principals
	 * at or before `at` (epoch seconds) are refused from now on, and every
	 * running app restarts so no in-flight call keeps the old authority. App
	 * storage survives; only memory and open calls are dropped.
	 */
	async revokeSessions(input: {
		organizationId: string;
		workspaceId: string;
		principalIds: string[];
		at: number;
	}) {
		const scope = `${input.organizationId}:${input.workspaceId}`;
		const currentScope = this.ctx.storage.kv.get<string>("scope");
		if (currentScope && currentScope !== scope)
			throw new Error("Workspace host scope mismatch");
		// A cut older than one session lifetime can no longer match a live session.
		for (const [key, cut] of this.ctx.storage.kv.list<number>({
			prefix: "cut:",
		}))
			if (cut < input.at - APP_SESSION_TTL_SECONDS)
				this.ctx.storage.kv.delete(key);
		for (const id of input.principalIds) {
			const previous = this.ctx.storage.kv.get<number>(`cut:${id}`) ?? 0;
			this.ctx.storage.kv.put(`cut:${id}`, Math.max(previous, input.at));
		}
		let restarted = 0;
		for (const [key] of this.ctx.storage.kv.list({ prefix: "code:" })) {
			this.ctx.facets.abort(key.slice(5), new Error("App access changed"));
			this.ctx.storage.kv.delete(key);
			restarted += 1;
		}
		return { restarted };
	}
	/**
	 * Hold a running slot for one app before calling it. Cloudflare refuses a
	 * Durable Object more than ten distinct Dynamic Workers in flight, and each
	 * running app keeps its worker counted until it stops. A workspace with
	 * more apps than that pauses its least recently used idle app; the paused
	 * app keeps its storage and starts again on its next call.
	 */
	async #enter(name: string) {
		for (;;) {
			const calls = this.#running.get(name);
			if (calls !== undefined) {
				this.#running.delete(name);
				this.#running.set(name, calls + 1);
				return;
			}
			if (this.#running.size < MAX_RUNNING_APPS) {
				this.#running.set(name, 1);
				return;
			}
			const idle = [...this.#running].find(([, n]) => n === 0)?.[0];
			if (idle !== undefined) {
				this.#running.delete(idle);
				try {
					this.ctx.facets.abort(idle, new Error("App paused to make room"));
				} catch {
					// A facet already deleted or stopped holds no worker.
				}
				continue;
			}
			await new Promise<void>((resolve) => this.#roomWaiters.push(resolve));
		}
	}
	#leave(name: string) {
		const calls = this.#running.get(name);
		if (calls !== undefined) this.#running.set(name, calls - 1);
		for (const wake of this.#roomWaiters.splice(0)) wake();
	}
	/** The signed revision's stored code, refused unless it hashes to the session's digest. */
	async #revisionFiles(session: VerifiedSession) {
		const { coreDb, withCoreStore } =
			await import("@tedix/db/core-store/scope");
		const { getOsGadgetCode } =
			await import("@tedix/db/queries/os-workspaces/gadget-revisions");
		const row = await withCoreStore(this.env, () =>
			getOsGadgetCode(coreDb(this.env), {
				organizationId: session.organizationId,
				revisionId: session.revisionId,
			}),
		);
		if (!row || row.gadgetId !== session.gadgetId)
			throw new Error("App code does not match the signed revision");
		return signedFiles(JSON.parse(row.files), session);
	}
	#cutOff(session: VerifiedSession): boolean {
		const issuedAt = session.expiresAt - APP_SESSION_TTL_SECONDS;
		return [
			session.principal.id,
			session.actorUserId,
			session.shareLinkId,
		].some((id) => {
			if (!id) return false;
			const cut = this.ctx.storage.kv.get<number>(`cut:${id}`);
			return cut !== undefined && issuedAt <= cut;
		});
	}
	async call(input: Parameters<WorkspaceAppHostDO["callTimed"]>[0]) {
		return (await this.callTimed(input)).value;
	}
	/** `call` plus how long the app waited on Tedix capabilities. */
	async callTimed(input: {
		callId?: string;
		session: string;
		/** Required for drafts; a published revision's code is read on a cold start. */
		files?: Record<string, string>;
		/** The API's access check for this call, forwarded with each data read. */
		callGrant?: string;
		method: string;
		args: unknown[];
	}) {
		const session = await verifyWorkspaceAppSession(
			this.env.SECRETS_MASTER_KEY,
			input.session,
		);
		return this.#queued(session, () => this.#call(input));
	}
	/**
	 * What an app's server.js saved with `ctx.storage.kv`, for its owner or
	 * builder. The host asks the app's own object for its records through
	 * host-owned methods of the invocation wrapper: the app class is never
	 * constructed and no capability is passed, so none of the app's code runs
	 * for this. A builder can already read this storage by editing the app's
	 * code, so the view grants nothing new.
	 */
	async storage(
		input: AppServerStorageRequest,
	): Promise<AppServerStorageReply> {
		const session = await verifyWorkspaceAppSession(
			this.env.SECRETS_MASTER_KEY,
			input.session,
		);
		if (
			(session.role !== "build" && session.role !== "owner") ||
			session.previewId
		)
			throw new Error("FORBIDDEN: App storage requires build access");
		return this.#queued(session, async () => {
			if (this.#cutOff(session)) throw new Error("App access changed");
			this.#claimScope(session);
			const facet = (await this.#facet(session)) as unknown as {
				storageList(
					prefix: string | null,
					after: string | null,
					limit: number,
				): Promise<unknown>;
				storageDelete(key: string): Promise<unknown>;
			};
			if (input.operation === "delete")
				return { deleted: (await facet.storageDelete(input.key)) === true };
			return storagePage(
				await facet.storageList(
					input.prefix ?? null,
					input.after ?? null,
					input.limit,
				),
				input.limit,
			);
		});
	}
	/** Run one step against an app after the steps already queued for it. */
	async #queued<T>(session: VerifiedSession, run: () => Promise<T>) {
		const key = `${session.gadgetId}:${session.previewId ?? "main"}`;
		const name = appFacetName(session);
		// Retained RPC references must be revoked before another caller enters
		// the same program, including while an earlier call awaits an API reply.
		const previous = this.#calls.get(key) ?? Promise.resolve();
		const task = previous
			.catch(() => {})
			.then(async () => {
				await this.#enter(name);
				try {
					return await run();
				} finally {
					this.#leave(name);
				}
			});
		this.#calls.set(key, task);
		try {
			return await task;
		} finally {
			if (this.#calls.get(key) === task) this.#calls.delete(key);
		}
	}
	/** This host serves one workspace; the first session it sees fixes which. */
	#claimScope(session: VerifiedSession) {
		const scope = `${session.organizationId}:${session.workspaceId}`;
		const currentScope = this.ctx.storage.kv.get<string>("scope");
		if (currentScope && currentScope !== scope)
			throw new Error("Workspace host scope mismatch");
		this.ctx.storage.kv.put("scope", scope);
	}
	/** The app's running object for the signed revision, started if needed. */
	async #facet(session: VerifiedSession, inputFiles?: Record<string, string>) {
		// A published revision's code is read here only when no isolate holds it,
		// so a warm call carries no source; a draft always arrives with its files.
		if (!inputFiles && (session.previewId || !session.codeDigest))
			throw new Error("App code does not match the signed revision");
		const files = inputFiles
			? await signedFiles(inputFiles, session)
			: () => this.#revisionFiles(session);
		if (
			!session.previewId &&
			this.ctx.storage.kv.get(
				`retired:${session.gadgetId}:${session.revisionId}`,
			)
		)
			throw new Error("App revision changed");
		const name = appFacetName(session);
		if (this.ctx.storage.kv.get(`closed:${name}`))
			throw new Error("App draft closed");
		// The invocation wrapper is cached alongside user code by Worker Loader.
		const codeId = `${appRuntimeCodeId({ ...session, draftId: session.previewId })}${session.proposalId ? `:s${session.proposalSequence}` : ""}:host-v4`;
		const previous = this.ctx.storage.kv.get<string>(`code:${name}`);
		if (previous && previous !== codeId)
			this.ctx.facets.abort(name, new Error("App revision changed"));
		this.ctx.storage.kv.put(`code:${name}`, codeId);
		return this.ctx.facets.get(name, () => {
			const worker = loadAppRuntimeWorker(
				withDynamicWorkerLoaderDiagnostics(this.env.LOADER, {
					surface: "workspace_app_runtime",
					reason: "workspace_app_invocation",
				}),
				codeId,
				files,
				{
					compatibilityDate: session.compatibilityDate,
					invocation: {
						config: session.config ?? {},
						tails: [
							this.ctx.exports.WorkspaceAppTail({
								props: {
									organizationId: session.organizationId,
									workspaceId: session.workspaceId,
									gadgetId: session.gadgetId,
									revisionId: session.revisionId,
								},
							}),
						],
					},
				},
			);
			return { class: worker.getDurableObjectClass("AppInvocation") };
		});
	}
	async #call(input: {
		callId?: string;
		session: string;
		/** Required for drafts; a published revision's code is read on a cold start. */
		files?: Record<string, string>;
		/** The API's access check for this call, forwarded with each data read. */
		callGrant?: string;
		method: string;
		args: unknown[];
	}) {
		const session = await verifyWorkspaceAppSession(
			this.env.SECRETS_MASTER_KEY,
			input.session,
		);
		if (!appRuntimePermission({ ...session, operation: "app.call" }).allowed)
			throw new Error("App interaction requires use access");
		if (this.#cutOff(session)) throw new Error("App access changed");
		const method = AppRuntimeMethodSchema.parse(input.method);
		const connectionEvent = session.principal.kind === "connection_event";
		if (connectionEvent && method !== "onEvent")
			throw new Error("Connection delivery requires onEvent");
		const args = AppRuntimeArgumentsSchema.parse(input.args);
		this.#claimScope(session);
		const connectedApp = `connection-events:${session.gadgetId}`;
		if (
			session.principal.kind === "share_session" &&
			this.ctx.storage.kv.get(connectedApp)
		)
			throw new Error("FORBIDDEN: This app receives connection data");
		const deliveryKey = connectionEvent
			? `connection-event:${session.gadgetId}:${session.principal.id}`
			: undefined;
		if (deliveryKey && this.ctx.storage.kv.get(deliveryKey))
			return { value: null, capabilityMs: 0 };
		const facet = await this.#facet(session, input.files);
		const timing = { capabilityMs: 0 };
		const endpoint = this.ctx.exports.WorkspaceAppCapability({
			props: {
				...session,
				token: input.session,
				...(input.callGrant ? { callGrant: input.callGrant } : {}),
			},
		});
		// Times how long the app waits on Tedix, for the caller's Server-Timing.
		const capability = new Proxy(endpoint, {
			get: (target, key) => {
				if (typeof key !== "string" || !CAPABILITY_METHODS.has(key))
					return Reflect.get(target, key);
				return async (...args: unknown[]) => {
					const started = Date.now();
					try {
						return await (
							target as unknown as Record<
								string,
								(...args: unknown[]) => Promise<unknown>
							>
						)[key]!(...args);
					} finally {
						timing.capabilityMs += Date.now() - started;
					}
				};
			},
		});
		const invocation =
			session.role === "use"
				? new AppReadCapability(capability)
				: new AppBuildCapability(capability);
		// Explicit projection: never expose the signed token or other session fields.
		const caller: AppRuntimeCallerContext = {
			principal: { kind: session.principal.kind, id: session.principal.id },
			...(session.actorUserId ? { actorUserId: session.actorUserId } : {}),
			role: session.role,
			organizationId: session.organizationId,
			workspaceId: session.workspaceId,
			gadgetId: session.gadgetId,
			preview: session.previewId !== undefined,
			...(session.principal.kind === "share_session" && session.guestName
				? { guest: { name: session.guestName, selfReported: true as const } }
				: {}),
		};
		const traceToken = input.callId ? crypto.randomUUID() : undefined;
		if (traceToken) {
			const expiresAt = Date.now() + 3_600_000;
			this.ctx.storage.kv.put(`app-call:${traceToken}`, {
				callId: input.callId,
				gadgetId: session.gadgetId,
				revisionId: session.revisionId,
				expiresAt,
			});
			await this.#scheduleExpiry(expiresAt);
		}
		try {
			if (this.#cutOff(session)) throw new Error("App access changed");
			// App storage can retain provider data after a grant or revision is removed.
			if (connectionEvent) this.ctx.storage.kv.put(connectedApp, true);
			const value = await (
				facet as unknown as {
					invoke(
						method: string,
						args: unknown[],
						capability: unknown,
						caller: AppRuntimeCallerContext,
						traceToken?: string,
						console?: AppConsole,
					): Promise<unknown>;
				}
			).invoke(
				method,
				args,
				invocation,
				caller,
				traceToken,
				input.callId
					? new AppConsole(async (level, message, timestamp, sequence) => {
							await this.recordTail({
								organizationId: session.organizationId,
								workspaceId: session.workspaceId,
								gadgetId: session.gadgetId,
								revisionId: session.revisionId,
								tailId: crypto.randomUUID(),
								callId: input.callId,
								events: [
									{
										outcome: "ok",
										live: true,
										timestamp,
										sequence,
										logs: [{ level, message, timestamp }],
										exceptions: [],
									},
								],
							});
						})
					: undefined,
			);
			if (deliveryKey) {
				this.ctx.storage.kv.put(deliveryKey, true);
				return { value: null, capabilityMs: timing.capabilityMs };
			}
			return { value, capabilityMs: timing.capabilityMs };
		} finally {
			invocation.close();
		}
	}
}

export type AppServerStorageRequest = { session: string } & (
	| { operation: "list"; prefix?: string; after?: string; limit: number }
	| { operation: "delete"; key: string }
);

/** The API validates values again; `unknown` keeps RPC stub types shallow. */
type AppServerStorageReply =
	| { deleted: boolean }
	| {
			items: Array<Omit<AppServerStorageRecord, "value"> & { value: unknown }>;
			nextAfter: string | null;
	  };

/**
 * One page of an app's storage, checked like any reply from app code: the
 * app's own isolate produced it, so its shape and sizes are not trusted.
 */
function storagePage(reply: unknown, limit: number) {
	const malformed = () => new Error("App storage reply was malformed");
	if (!Array.isArray(reply) || reply.length > limit + 1) throw malformed();
	const items = reply.map((entry): AppServerStorageRecord => {
		if (!Array.isArray(entry) || entry.length !== 3) throw malformed();
		const [key, json, size] = entry as unknown[];
		if (
			typeof key !== "string" ||
			key.length === 0 ||
			key.length > 2048 ||
			typeof size !== "number" ||
			!Number.isSafeInteger(size) ||
			size < 0
		)
			throw malformed();
		if (json === null)
			return size > APP_SERVER_STORAGE_VALUE_LIMIT
				? { key, value: null, size, omitted: "too_large" }
				: { key, value: null, size: 0, omitted: "not_json" };
		if (
			typeof json !== "string" ||
			json.length > APP_SERVER_STORAGE_VALUE_LIMIT
		)
			throw malformed();
		return { key, value: JSON.parse(json) as JsonValue, size: json.length };
	});
	const visible = items.slice(0, limit);
	return {
		items: visible,
		nextAfter: items.length > limit ? visible.at(-1)!.key : null,
	};
}

function appFacetName(session: VerifiedSession) {
	return `app:${session.gadgetId}${session.previewId ? `:draft:${session.previewId}` : ""}`;
}

async function signedFiles(files: unknown, session: VerifiedSession) {
	const parsed = AppRuntimeFilesSchema.parse(files);
	if (
		(!parsed["server.js"] && !parsed["server.ts"]) ||
		Object.hasOwn(parsed, "__tedix_invocation.js") ||
		(await appRuntimeCodeDigest(parsed)) !== session.codeDigest
	)
		throw new Error("App code does not match the signed revision");
	return parsed;
}

/** Below Cloudflare's ten in-flight Dynamic Workers per Durable Object, with headroom. */
const MAX_RUNNING_APPS = 8;

const CAPABILITY_METHODS = new Set([
	"outputsRead",
	"skillsRead",
	"workRead",
	"outputsPatch",
	"outputsWrite",
	"skillsRun",
	"connectionsCall",
]);

class AppConsole extends RpcTarget {
	#write: (
		level: string,
		message: string,
		timestamp: number,
		sequence: number,
	) => Promise<void>;
	constructor(
		write: (
			level: string,
			message: string,
			timestamp: number,
			sequence: number,
		) => Promise<void>,
	) {
		super();
		this.#write = write;
	}
	write(level: string, message: string, timestamp: number, sequence: number) {
		return this.#write(level, message, timestamp, sequence);
	}
}

class AppReadCapability extends RpcTarget {
	#active = true;
	#endpoint: Service<WorkspaceAppCapability>;
	constructor(endpoint: Service<WorkspaceAppCapability>) {
		super();
		this.#endpoint = endpoint;
	}
	protected assertActive() {
		if (!this.#active) throw new Error("App capability expired");
	}
	close() {
		this.#active = false;
	}
	outputsRead(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputsRead(slot, args);
	}
	skillsRead(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.skillsRead(slot, args);
	}
	workRead(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.workRead(slot, args);
	}
}
class AppBuildCapability extends AppReadCapability {
	#endpoint: Service<WorkspaceAppCapability>;
	constructor(endpoint: Service<WorkspaceAppCapability>) {
		super(endpoint);
		this.#endpoint = endpoint;
	}
	outputsPatch(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputsPatch(slot, args);
	}
	outputsWrite(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.outputsWrite(slot, args);
	}
	skillsRun(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.skillsRun(slot, args);
	}
	connectionsCall(slot: string, args: unknown) {
		this.assertActive();
		return this.#endpoint.connectionsCall(slot, args);
	}
}

export class WorkspaceAppCapability extends WorkerEntrypoint<
	WorkspaceAppHostEnv,
	CapabilityProps
> {
	async outputsRead(slot: string, args: unknown) {
		return this.#invoke("outputs.read", slot, args);
	}
	async skillsRead(slot: string, args: unknown) {
		return this.#invoke("skills.read", slot, args);
	}
	async workRead(slot: string, args: unknown) {
		return this.#invoke("work.read", slot, args);
	}
	async outputsPatch(slot: string, args: unknown) {
		return this.#invoke("outputs.patch", slot, args);
	}
	async outputsWrite(slot: string, args: unknown) {
		return this.#invoke("outputs.write", slot, args);
	}
	async skillsRun(slot: string, args: unknown) {
		return this.#invoke("skills.run", slot, args);
	}
	async connectionsCall(slot: string, args: unknown) {
		return this.#invoke("connections.call", slot, args);
	}
	async #invoke(operation: AppRuntimeOperation, slot: string, args: unknown) {
		const props = this.ctx.props;
		if (
			Date.now() >= props.expiresAt * 1000 ||
			!appRuntimePermission({ ...props, operation, slot }).allowed
		)
			throw new Error("App capability denied");
		if (operation === "outputs.read") {
			const local = await readWorkspaceAppOutput(this.env, props, slot).catch(
				(error: unknown) => {
					console.warn("workspace_app_output_read_fell_back", {
						event: "workspace_app_output_read_fell_back",
						slot,
						error: error instanceof Error ? error.message : String(error),
					});
					return undefined;
				},
			);
			if (local) return local;
		}
		try {
			return await callRpc(
				["osAppRuntime", "capability"],
				{
					session: props.token,
					...(props.callGrant ? { callGrant: props.callGrant } : {}),
					operation,
					slot,
					args,
				},
				{
					apiUrl: "https://api",
					fetch: serviceBindingFetch(this.env.API_SERVICE),
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Org-Id": props.organizationId,
					},
				},
			);
		} catch (error) {
			if (error instanceof RpcCallError) {
				const parsed = parseRpcErrorBody(error.detail);
				if (parsed?.code && parsed.message)
					throw new Error(`${parsed.code}: ${parsed.message}`);
			}
			throw error;
		}
	}
}

function parseRpcErrorBody(
	detail: string,
): { code?: string; message?: string } | null {
	try {
		const parsed = JSON.parse(detail) as Record<string, unknown>;
		const payload =
			parsed && typeof parsed.json === "object" && parsed.json !== null
				? (parsed.json as Record<string, unknown>)
				: parsed;
		return {
			code: typeof payload.code === "string" ? payload.code : undefined,
			message:
				typeof payload.message === "string" ? payload.message : undefined,
		};
	} catch {
		return null;
	}
}

export class WorkspaceAppTail extends WorkerEntrypoint<
	WorkspaceAppHostEnv,
	{
		organizationId: string;
		workspaceId: string;
		gadgetId: string;
		revisionId: string;
	}
> {
	async tail(events: TraceItem[]) {
		const host = durableObjectStubByName(
			this.env.WORKSPACE_APP_HOST,
			this.env,
			`${this.ctx.props.organizationId}:${this.ctx.props.workspaceId}`,
		);
		for (const event of events)
			await host.recordTail({
				...this.ctx.props,
				tailId: crypto.randomUUID(),
				traceTokens: event.logs
					.filter(
						(log) =>
							log.message[0] === "__tedix_app_trace__" &&
							typeof log.message[1] === "string",
					)
					.map((log) => log.message[1] as string),
				events: [
					{
						outcome: event.outcome,
						timestamp: event.eventTimestamp,
						truncated:
							event.truncated ||
							event.logs.length > 201 ||
							event.exceptions.length > 5,
						logs: event.logs
							.filter((log) => log.message[0] !== "__tedix_app_trace__")
							.slice(0, 200)
							.map((log) => ({
								level: log.level,
								timestamp: log.timestamp,
								message: JSON.stringify(log.message).slice(0, 2000),
							})),
						exceptions: event.exceptions.slice(0, 5).map((exception) => ({
							name: exception.name,
							message: exception.message.slice(0, 2000),
						})),
					},
				],
			});
	}
}
