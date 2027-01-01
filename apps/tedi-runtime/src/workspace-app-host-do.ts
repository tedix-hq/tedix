import { DurableObject } from "cloudflare:workers";
import {
	type BillingReadPosition,
	type BillingReadSlice,
	countBillingReads,
	countInParts,
} from "@tedix/api-contract/utils/billing-read-counts";
import type { BillingReadCounter } from "./billing-read-counter";
import {
	APP_SESSION_TTL_SECONDS,
	verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import {
	AppRuntimeArgumentsSchema,
	AppRuntimeMethodSchema,
	AppRuntimeFilesSchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	type AppInvocationResult,
	type AppRuntimeCallerContext,
	appRuntimeCodeDigest,
	appRuntimeCodeId,
	appRuntimePermission,
} from "@tedix/api-contract/utils/app-runtime";
import { loadAppRuntimeWorker } from "@tedix/api-contract/utils/app-runtime-loader";
import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { withDynamicWorkerLoaderDiagnostics } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import type {
	PendingAppTrace,
	WorkspaceAppHostEnv,
} from "./workspace-app-host-env";
import {
	proxyAppStorage,
	type AppServerStorageReply,
	type AppServerStorageRequest,
} from "./workspace-app-storage-proxy";
import {
	AppBuildCapability,
	AppCallReport,
	AppConsole,
	AppReadCapability,
	CAPABILITY_METHODS,
} from "./workspace-app-capability";

type VerifiedSession = Awaited<ReturnType<typeof verifyWorkspaceAppSession>>;
/** Transient delivery failures a queued trace may have before it is dropped. */
const MAX_TAIL_DELIVERY_FAILURES = 5;
type StoredAppTrace = PendingAppTrace & { failures?: number };
/** How long a declared read's trace waits for the API to record its run. */
const DECLARED_READ_TRACE_DELAY_MS = 2000;

interface AppCallInput {
	callId?: string;
	session: string;
	/** Required for drafts; a published revision's code is read on a cold start. */
	files?: Record<string, string>;
	/** The API's access check for this call, forwarded with each data read. */
	callGrant?: string;
	/** The author declared this method a read; the reply says whether it was one. */
	declaredRead?: boolean;
	method: string;
	args: unknown[];
}

export interface AppCallResult {
	value: unknown;
	/** The app's own error message; there is no value then. */
	failed?: string;
	/** How long the app waited on Tedix capabilities. */
	capabilityMs: number;
	/** The published app's own storage changed. Always false for a draft or preview. */
	changed: boolean;
	/** The call did nothing worth recording: no change, no grant used, no log line. */
	readOnly: boolean;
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
		let declaredRead = false;
		if (traceTokens) {
			// Resolve only host-issued tokens; app console output cannot choose a receipt.
			const link = traceTokens
				.map((token) =>
					this.ctx.storage.kv.get<{
						callId: string;
						gadgetId: string;
						revisionId: string;
						expiresAt: number;
						declaredRead?: boolean;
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
			declaredRead = link?.declaredRead === true;
		}
		for (const token of traceTokens ?? [])
			this.ctx.storage.kv.delete(`app-call:${token}`);
		// A read that ended well and logged nothing has nothing to trace.
		if (declaredRead && isEmptyTrace(trace)) return;
		await this.ctx.storage.put(`app-tail:${trace.tailId}`, pending);
		this.#tailVersion += 1;
		if (declaredRead) {
			// Its run is recorded only after the call, and the trace links to it.
			await this.ctx.storage.setAlarm(
				Date.now() + DECLARED_READ_TRACE_DELAY_MS,
			);
			return;
		}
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
		const pending = await this.ctx.storage.list<StoredAppTrace>({
			prefix: "app-tail:",
			limit: 50,
		});
		for (const [key, { failures = 0, ...trace }] of pending) {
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
			} catch (error) {
				// A trace the API refuses, or one that keeps failing, must not hold back later traces.
				const status = error instanceof RpcCallError ? error.status : 0;
				const refused =
					status >= 400 && status < 500 && status !== 408 && status !== 429;
				if (refused || failures + 1 >= MAX_TAIL_DELIVERY_FAILURES) {
					console.warn("workspace_app_trace_dropped", {
						tailId: trace.tailId,
						gadgetId: trace.gadgetId,
						revisionId: trace.revisionId,
						status,
						failures: failures + 1,
						error: error instanceof Error ? error.message : String(error),
					});
					await this.ctx.storage.delete(key);
					continue;
				}
				await this.ctx.storage.put(key, { ...trace, failures: failures + 1 });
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
	async call(input: AppCallInput) {
		const { value, failed } = await this.callTimed(input);
		if (failed !== undefined) throw new Error(failed);
		return value;
	}
	/** `call` plus what the call did; see `AppCallResult`. */
	async callTimed(input: AppCallInput): Promise<AppCallResult> {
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
			return proxyAppStorage(await this.#facet(session), input);
		});
	}
	/**
	 * Read-only operator RPC: counts rows in this host's own records and in the
	 * storage of each of its apps. See `billing-read-counts.ts`.
	 */
	async billingReadCounts(
		from?: BillingReadPosition,
	): Promise<BillingReadSlice> {
		return countInParts(
			[
				{
					id: "",
					name: "app host",
					read: (at) => countBillingReads(this.ctx.storage, at),
				},
				...[...(await this.#appNames())].map((name) => ({
					id: name,
					name: "app storage",
					read: (at?: BillingReadPosition) => this.#countApp(name, at),
				})),
			],
			from,
		);
	}
	/** Apps with storage here; a cut of access forgets which ones ran. */
	async #appNames(): Promise<Set<string>> {
		const names = new Set<string>();
		for (const [key] of this.ctx.storage.kv.list({ prefix: "code:" }))
			names.add(key.slice(5));
		const [organizationId, workspaceId] = (
			this.ctx.storage.kv.get<string>("scope") ?? ""
		).split(":");
		if (!organizationId || !workspaceId) return names;
		const [{ coreDb, withCoreStore }, { listOsGadgets }] = await Promise.all([
			import("@tedix/db/core-store/scope"),
			import("@tedix/db/queries/os-workspaces/gadgets"),
		]);
		const apps = await withCoreStore(this.env, () =>
			listOsGadgets(coreDb(this.env), organizationId, {
				workspaceId,
				limit: 500,
			}),
		);
		for (const { id } of apps) names.add(`app:${id}`);
		return names;
	}
	/** Waits its turn like a call, and stops the app so none of its code runs. */
	#countApp(name: string, from?: BillingReadPosition) {
		const [, gadgetId, , draftId = "main"] = name.split(":");
		return this.#inTurn(`${gadgetId}:${draftId}`, name, async () => {
			const { exports, facets } = this.ctx as unknown as {
				exports: { BillingReadCounter: unknown };
				facets: {
					abort(name: string, reason: Error): void;
					get(
						name: string,
						start: () => { class: unknown },
					): BillingReadCounter;
				};
			};
			const stop = () => {
				try {
					facets.abort(name, new Error("App paused to count its rows"));
				} catch {
					// It was not running.
				}
			};
			stop();
			try {
				return await facets
					.get(name, () => ({ class: exports.BillingReadCounter }))
					.billingReadCounts(from);
			} finally {
				stop();
			}
		});
	}
	/** Run one step against an app after the steps already queued for it. */
	#queued<T>(session: VerifiedSession, run: () => Promise<T>) {
		return this.#inTurn(
			`${session.gadgetId}:${session.previewId ?? "main"}`,
			appFacetName(session),
			run,
		);
	}
	async #inTurn<T>(key: string, name: string, run: () => Promise<T>) {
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
		const codeId = `${appRuntimeCodeId({ ...session, draftId: session.previewId })}${session.proposalId ? `:s${session.proposalSequence}` : ""}:host-v5`;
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
	async #call(input: AppCallInput): Promise<AppCallResult> {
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
			return {
				value: null,
				capabilityMs: 0,
				changed: false,
				readOnly: false,
			};
		const facet = await this.#facet(session, input.files);
		const timing = { capabilityMs: 0 };
		let usedGrant = false;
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
					usedGrant = true;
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
			...(session.workspaceAdmin ? { workspaceAdmin: true as const } : {}),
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
				...(input.declaredRead ? { declaredRead: true } : {}),
			});
			await this.#scheduleExpiry(expiresAt);
		}
		const report = new AppCallReport();
		const published = session.previewId === undefined;
		try {
			if (this.#cutOff(session)) throw new Error("App access changed");
			// App storage can retain provider data after a grant or revision is removed.
			if (connectionEvent) this.ctx.storage.kv.put(connectedApp, true);
			const { value, changed, logs } = await (
				facet as unknown as {
					invoke(
						method: string,
						args: unknown[],
						capability: unknown,
						caller: AppRuntimeCallerContext,
						traceToken: string | undefined,
						console: AppConsole | undefined,
						report: AppCallReport,
					): Promise<AppInvocationResult>;
				}
			).invoke(
				method,
				args,
				invocation,
				caller,
				traceToken,
				// Live lines link to a run; a declared read may not get one, and its
				// lines arrive with the trace after the call.
				input.callId && !input.declaredRead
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
				report,
			);
			const did = {
				capabilityMs: timing.capabilityMs,
				changed: published && changed,
				readOnly: !changed && !usedGrant && logs === 0,
			};
			if (deliveryKey) {
				this.ctx.storage.kv.put(deliveryKey, true);
				return { value: null, ...did };
			}
			return { value, ...did };
		} catch (error) {
			if (!published || !report.storageChanged) throw error;
			// An error thrown across the object boundary could not carry `changed`.
			return {
				value: null,
				failed: error instanceof Error ? error.message : String(error),
				capabilityMs: timing.capabilityMs,
				changed: true,
				readOnly: false,
			};
		} finally {
			invocation.close();
		}
	}
}

/** A trace that says only "this call ended well". */
function isEmptyTrace(trace: PendingAppTrace) {
	return trace.events.every((event) => {
		const { outcome, logs, exceptions, truncated } = event as {
			outcome?: string;
			logs?: unknown[];
			exceptions?: unknown[];
			truncated?: boolean;
		};
		return (
			outcome === "ok" && !truncated && !logs?.length && !exceptions?.length
		);
	});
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
