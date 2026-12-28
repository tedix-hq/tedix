import { DurableObject } from "cloudflare:workers";
import {
	isConsumedRefresh,
	isLogoutReplay,
	readRefreshRotationState,
	recordConsumedRefresh,
	recordLogoutReplay,
	writeRefreshRotationState,
} from "@tedix/db/queries/durable-sqlite/session-rotation";
import {
	type SessionRotationStoreDb,
	openSessionRotationStore,
} from "@tedix/db/session-rotation-store/store";
import { validateUserSession } from "@tedix/auth/user-session";
import {
	logoutDescopeSession,
	resumeDescopeSession,
	selectDescopeTenantSession,
} from "@tedix/auth/web";
import type { BrokerEnv } from "./env";
import { fingerprint } from "./references";
import {
	AUTH_SESSION_MAX_AGE_SECONDS,
	MAX_REFRESH_TOKEN_LENGTH,
	TENANT_ID_PATTERN,
	TRACE_ID_PATTERN,
} from "./session-constants";
import { sessionExceptionTopology } from "./session-log";

type RotationState = {
	generation: number;
	currentFingerprint: string | null;
	status: "ready" | "reauth_required";
};

export type RotateSessionInput = {
	refreshToken: string;
	tenantId: string;
	traceId: string;
};

type ResumeSessionInput = Omit<RotateSessionInput, "tenantId"> & {
	sessionToken?: string;
};
type LogoutSessionInput = ResumeSessionInput;
type SessionMutationInput = ResumeSessionInput & { tenantId: string | null };

type RotateSessionResult =
	| {
			ok: true;
			generation: number;
			refreshCookieMaxAge?: number;
			refreshToken: string;
			sessionToken: string;
	  }
	| {
			ok: false;
			clearRefreshCookie: boolean;
			reason: "descope_rejected" | "invalid_input" | "refresh_chain_invalid";
	  };

type LogoutSessionResult =
	| {
			ok: true;
			outcome: "revoked" | "already_invalid" | "unconfirmed";
	  }
	| {
			ok: false;
			clearRefreshCookie: true;
			reason: "invalid_input" | "refresh_chain_invalid";
	  };

function isRotateSessionInput(value: unknown): value is RotateSessionInput {
	if (!value || typeof value !== "object") return false;
	const input = value as Record<string, unknown>;
	return (
		typeof input.refreshToken === "string" &&
		input.refreshToken.length > 0 &&
		input.refreshToken.length <= MAX_REFRESH_TOKEN_LENGTH &&
		(input.sessionToken === undefined ||
			(typeof input.sessionToken === "string" &&
				input.sessionToken.length > 0 &&
				input.sessionToken.length <= MAX_REFRESH_TOKEN_LENGTH)) &&
		typeof input.tenantId === "string" &&
		TENANT_ID_PATTERN.test(input.tenantId) &&
		typeof input.traceId === "string" &&
		TRACE_ID_PATTERN.test(input.traceId)
	);
}

function isResumeSessionInput(value: unknown): value is ResumeSessionInput {
	if (!value || typeof value !== "object") return false;
	const input = value as Record<string, unknown>;
	return (
		typeof input.refreshToken === "string" &&
		input.refreshToken.length > 0 &&
		input.refreshToken.length <= MAX_REFRESH_TOKEN_LENGTH &&
		typeof input.traceId === "string" &&
		TRACE_ID_PATTERN.test(input.traceId)
	);
}

function event(
	eventCode:
		| "session_rotation_failure"
		| "session_rotation_success"
		| "session_logout",
	input: { tenantId?: string | null; traceId: string },
	outcome: string,
	startedAt: number,
): void {
	console.info(
		JSON.stringify({
			eventCode,
			traceId: input.traceId,
			tenantId: input.tenantId ?? null,
			outcome,
			durationMs: Date.now() - startedAt,
		}),
	);
}

/**
 * The single refresh-rotation owner for one opaque browser-session handle.
 *
 * Raw refresh credentials live only in active RPC promises. SQLite stores a
 * one-way fingerprint and monotonic generation so an evicted object can reject
 * a consumed predecessor without retaining a credential. The explicit promise
 * tail is necessary because Durable Objects may interleave requests while an
 * external Descope fetch is pending.
 */
export class SessionRotationOwner extends DurableObject<BrokerEnv> {
	private queueTail: Promise<void> = Promise.resolve();
	private readonly inFlight = new Map<string, Promise<RotateSessionResult>>();
	private readonly logoutInFlight = new Map<
		string,
		Promise<LogoutSessionResult>
	>();
	private activeRefreshToken: string | null = null;
	private readonly activeLineage = new Set<string>();
	private pendingOperations = 0;
	private db!: SessionRotationStoreDb;

	constructor(ctx: DurableObjectState, env: BrokerEnv) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(() => {
			this.db = openSessionRotationStore(ctx.storage);
			return Promise.resolve();
		});
	}

	async customSessionsActive(): Promise<boolean> {
		return (
			this.readState()?.status === "ready" &&
			!this.ctx.storage.kv.get("osSignedOut")
		);
	}

	async endCustomSessions(): Promise<void> {
		this.ctx.storage.kv.put("osSignedOut", true);
		await this.ctx.storage.setAlarm(
			Date.now() + AUTH_SESSION_MAX_AGE_SECONDS * 1000,
		);
	}

	async rotate(input: RotateSessionInput): Promise<RotateSessionResult> {
		if (!isRotateSessionInput(input)) {
			return {
				ok: false,
				clearRefreshCookie: true,
				reason: "invalid_input",
			};
		}
		return this.enqueueSessionMutation(input);
	}

	async resume(input: ResumeSessionInput): Promise<RotateSessionResult> {
		if (!isResumeSessionInput(input)) {
			return {
				ok: false,
				clearRefreshCookie: true,
				reason: "invalid_input",
			};
		}
		return this.enqueueSessionMutation({ ...input, tenantId: null });
	}

	async logout(input: LogoutSessionInput): Promise<LogoutSessionResult> {
		if (!isResumeSessionInput(input)) {
			return {
				ok: false,
				clearRefreshCookie: true,
				reason: "invalid_input",
			};
		}
		// Count and queue the request before any await. An operation that
		// finishes while this one hashes its token would otherwise see no pending
		// work, drop the newest rotated token, and let this request replay the old
		// one. The in-memory key holds the raw token only for the call's lifetime.
		const coalescingKey = input.refreshToken;
		const existing = this.logoutInFlight.get(coalescingKey);
		if (existing) return existing;

		this.pendingOperations += 1;
		const operation = this.queueTail.then(async () =>
			this.executeLogout(input, await fingerprint(input.refreshToken)),
		);
		this.queueTail = operation.then(
			() => undefined,
			() => undefined,
		);
		const tracked = operation.finally(() => {
			this.finishOperation();
			if (this.logoutInFlight.get(coalescingKey) === tracked) {
				this.logoutInFlight.delete(coalescingKey);
			}
		});
		this.logoutInFlight.set(coalescingKey, tracked);
		return tracked;
	}

	private enqueueSessionMutation(
		input: SessionMutationInput,
	): Promise<RotateSessionResult> {
		// Count and queue synchronously; see logout() for why.
		const coalescingKey = `${input.refreshToken}:${input.tenantId ?? "@resume"}`;
		const existing = this.inFlight.get(coalescingKey);
		if (existing) return existing;

		this.pendingOperations += 1;
		const operation = this.queueTail.then(async () =>
			this.executeRotation(input, await fingerprint(input.refreshToken)),
		);
		this.queueTail = operation.then(
			() => undefined,
			() => undefined,
		);
		const tracked = operation.finally(() => {
			this.finishOperation();
			if (this.inFlight.get(coalescingKey) === tracked) {
				this.inFlight.delete(coalescingKey);
			}
		});
		this.inFlight.set(coalescingKey, tracked);
		return tracked;
	}

	private finishOperation(): void {
		this.pendingOperations -= 1;
		if (this.pendingOperations === 0) {
			this.activeRefreshToken = null;
			this.activeLineage.clear();
		}
	}

	private readState(): RotationState | null {
		return readRefreshRotationState(this.db);
	}

	private commitState(state: RotationState): void {
		writeRefreshRotationState(this.db, { ...state, nowMs: Date.now() });
	}

	private async executeRotation(
		input: SessionMutationInput,
		presentedFingerprint: string,
	): Promise<RotateSessionResult> {
		const startedAt = Date.now();
		const state = this.readState();
		const activeSuccessor = this.activeLineage.has(presentedFingerprint)
			? this.activeRefreshToken
			: null;
		if (!activeSuccessor && isConsumedRefresh(this.db, presentedFingerprint)) {
			event(
				"session_rotation_failure",
				input,
				"refresh_chain_invalid",
				startedAt,
			);
			return {
				ok: false,
				clearRefreshCookie: false,
				reason: "refresh_chain_invalid",
			};
		}
		const refreshToken = activeSuccessor ?? input.refreshToken;

		let selected = null;
		// A signed DS cannot establish that an unfamiliar DSR is still usable.
		if (
			!input.tenantId &&
			input.sessionToken &&
			(!state ||
				(state.status === "ready" &&
					state.currentFingerprint === presentedFingerprint))
		) {
			try {
				await validateUserSession(
					input.sessionToken,
					this.env,
					"session-broker:session",
				);
				// A freshly authenticated browser already has a signed, unexpired DS.
				// Adopt it without consuming the new DSR merely to reach the picker;
				// tenant selection is the single operation that rotates that family.
				selected = {
					refreshJwt: refreshToken,
					sessionJwt: input.sessionToken,
				};
			} catch (error) {
				console.warn(
					JSON.stringify({
						event: "descope.session_token_validation_failed",
						exception: sessionExceptionTopology(error),
					}),
				);
				// An absent/expired/invalid DS falls through to Descope refresh.
			}
		}
		selected ??= input.tenantId
			? await selectDescopeTenantSession({
					baseUrl: this.env.DESCOPE_BASE_URL,
					fetch,
					projectId: this.env.DESCOPE_PROJECT_ID,
					refreshToken,
					tenantId: input.tenantId,
				})
			: await resumeDescopeSession({
					baseUrl: this.env.DESCOPE_BASE_URL,
					fetch,
					projectId: this.env.DESCOPE_PROJECT_ID,
					refreshToken,
				});
		if (!selected?.refreshJwt) {
			if (
				state?.status === "ready" &&
				state.currentFingerprint !== presentedFingerprint
			) {
				event(
					"session_rotation_failure",
					input,
					"refresh_chain_invalid",
					startedAt,
				);
				return {
					ok: false,
					clearRefreshCookie: false,
					reason: "refresh_chain_invalid",
				};
			}
			const generation = state?.generation ?? 0;
			this.commitState({
				generation,
				currentFingerprint: presentedFingerprint,
				status: "reauth_required",
			});
			this.activeRefreshToken = null;
			this.activeLineage.clear();
			event("session_rotation_failure", input, "descope_rejected", startedAt);
			return {
				ok: false,
				clearRefreshCookie: true,
				reason: "descope_rejected",
			};
		}

		const nextFingerprint = await fingerprint(selected.refreshJwt);
		const generation = (state?.generation ?? 0) + 1;
		const consumedFingerprint =
			refreshToken === selected.refreshJwt
				? null
				: activeSuccessor
					? await fingerprint(activeSuccessor)
					: presentedFingerprint;
		this.ctx.storage.transactionSync(() => {
			if (consumedFingerprint) {
				const nowMs = Date.now();
				recordConsumedRefresh(this.db, {
					fingerprint: consumedFingerprint,
					nowMs,
					retainSinceMs: nowMs - AUTH_SESSION_MAX_AGE_SECONDS * 1000,
				});
			}
			this.commitState({
				generation,
				currentFingerprint: nextFingerprint,
				status: "ready",
			});
		});
		this.activeRefreshToken = selected.refreshJwt;
		this.activeLineage.add(presentedFingerprint);
		this.activeLineage.add(nextFingerprint);
		event("session_rotation_success", input, "rotated", startedAt);
		return {
			ok: true,
			generation,
			refreshCookieMaxAge: selected.refreshCookieMaxAge,
			refreshToken: selected.refreshJwt,
			sessionToken: selected.sessionJwt,
		};
	}

	private async executeLogout(
		input: LogoutSessionInput,
		presentedFingerprint: string,
	): Promise<LogoutSessionResult> {
		const startedAt = Date.now();
		if (isLogoutReplay(this.db, presentedFingerprint)) {
			event("session_logout", input, "already_invalid", startedAt);
			return { ok: true, outcome: "already_invalid" };
		}

		const state = this.readState();
		let refreshToken: string;
		if (this.activeRefreshToken) {
			if (!this.activeLineage.has(presentedFingerprint)) {
				event("session_logout", input, "refresh_chain_invalid", startedAt);
				return {
					ok: false,
					clearRefreshCookie: true,
					reason: "refresh_chain_invalid",
				};
			}
			refreshToken = this.activeRefreshToken;
		} else if (!state) {
			refreshToken = input.refreshToken;
			this.activeLineage.add(presentedFingerprint);
		} else if (
			state.status === "ready" &&
			state.currentFingerprint === presentedFingerprint
		) {
			refreshToken = input.refreshToken;
			this.activeLineage.add(presentedFingerprint);
		} else {
			event("session_logout", input, "refresh_chain_invalid", startedAt);
			return {
				ok: false,
				clearRefreshCookie: true,
				reason: "refresh_chain_invalid",
			};
		}

		const activeFingerprint = await fingerprint(refreshToken);
		const outcome = await logoutDescopeSession({
			baseUrl: this.env.DESCOPE_BASE_URL,
			fetch,
			projectId: this.env.DESCOPE_PROJECT_ID,
			refreshToken,
		});
		for (const replayFingerprint of new Set([
			...this.activeLineage,
			presentedFingerprint,
			activeFingerprint,
		])) {
			recordLogoutReplay(this.db, {
				fingerprint: replayFingerprint,
				nowMs: Date.now(),
			});
		}
		this.commitState({
			generation: state?.generation ?? 0,
			currentFingerprint: null,
			status: "reauth_required",
		});
		this.activeRefreshToken = null;
		this.activeLineage.clear();
		await this.ctx.storage.setAlarm(
			Date.now() + AUTH_SESSION_MAX_AGE_SECONDS * 1000,
		);
		event("session_logout", input, outcome, startedAt);
		return { ok: true, outcome };
	}

	async alarm(): Promise<void> {
		await this.ctx.storage.deleteAll();
	}
}
