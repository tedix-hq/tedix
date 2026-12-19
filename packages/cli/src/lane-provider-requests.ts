import type { NativeProviderApprovalProvider } from "@tedix/api-contract/schemas/work-attempt-steps";
import {
	buildNativeProviderApprovalInteraction,
	type ProviderApprovalInteractionPayload,
} from "./lane-provider-approval-interaction";
import {
	parseDecisionResponseToApproval,
	type ProviderApprovalDecision,
} from "./lane-provider-approval-response";

export const DEFAULT_PROVIDER_APPROVAL_TTL_MS = 5 * 60_000;

export interface LiveProviderRequestRegistration {
	providerRequestId: string;
	method: string;
	summary: string;
	ttlMs?: number;
	/** Delivers the decision to the original live provider callback. Returns false if the callback/transport is gone. */
	respond: (decision: ProviderApprovalDecision) => boolean;
	/** Called when the request expires or the Attempt ends/is replaced before a decision arrives. */
	abort: (reason: string) => void;
}

export type DeliverProviderDecisionResult =
	| { status: "delivered"; decision: ProviderApprovalDecision }
	| { status: "already_delivered"; decision: ProviderApprovalDecision }
	| { status: "missing_callback" }
	| { status: "expired" }
	| { status: "rejected_replaced_attempt" }
	| { status: "conflict"; reason: string };

export interface InteractionLookupResult {
	request: {
		id: string;
		state: "open" | "resolved" | "cancelled" | "expired";
		version: number;
		expiresAt?: string | null;
	};
	responses?: Array<{
		id: string;
		body: string;
		metadata?: Record<string, unknown>;
	}>;
}

type PendingCallbackEntry = {
	providerRequestId: string;
	callbackToken: string;
	method: string;
	summary: string;
	expiresAt: string;
	expiresAtMs: number;
	interactionId?: string;
	interactionVersion?: number;
	respond: (decision: ProviderApprovalDecision) => boolean;
	abort: (reason: string) => void;
	timer?: ReturnType<typeof setTimeout>;
};

/**
 * Bridges live provider approval callbacks for one exact coding Attempt to
 * Tedix Decisions interactions. Guarantees request-specific one-shot delivery
 * to the original live callback, expiry enforcement, and immediate rejection
 * when the Attempt ends or is replaced.
 */
export function createLaneProviderRequestBridge(options: {
	workItemId: string;
	attemptId: string;
	provider: NativeProviderApprovalProvider;
	targetUserId: string;
	createInteraction: (
		payload: ProviderApprovalInteractionPayload,
	) => Promise<{ id: string; version?: number }>;
	getInteraction?: (interactionId: string) => Promise<InteractionLookupResult>;
	cancelInteraction?: (
		interactionId: string,
		expectedVersion: number | undefined,
		reason: string,
	) => Promise<unknown>;
	now?: () => number;
	defaultTtlMs?: number;
}) {
	const now = options.now ?? Date.now;
	const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_PROVIDER_APPROVAL_TTL_MS;
	const pending = new Map<string, PendingCallbackEntry>();
	const delivered = new Map<
		string,
		{
			responseId: string;
			decision: ProviderApprovalDecision;
			deliveredAt: number;
		}
	>();
	let closed = false;
	let replaced = false;

	const deliveryKey = (providerRequestId: string, callbackToken: string) =>
		`${providerRequestId}:${callbackToken}`;

	const expireEntry = (entry: PendingCallbackEntry, reason: string) => {
		if (pending.get(entry.providerRequestId) !== entry) return;
		pending.delete(entry.providerRequestId);
		if (entry.timer) clearTimeout(entry.timer);
		entry.timer = undefined;
		try {
			entry.abort(reason);
		} catch {}
		if (entry.interactionId && options.cancelInteraction) {
			void options
				.cancelInteraction(
					entry.interactionId,
					entry.interactionVersion,
					reason,
				)
				.catch(() => {});
		}
	};

	return {
		get attemptId() {
			return options.attemptId;
		},
		get pendingCount() {
			return pending.size;
		},
		get isClosed() {
			return closed;
		},
		async register(input: LiveProviderRequestRegistration): Promise<
			| {
					status: "pending";
					callbackToken: string;
					interactionId: string;
					expiresAt: string;
			  }
			| { status: "rejected_replaced_attempt" }
			| { status: "failed"; error: string }
		> {
			if (closed || replaced) {
				try {
					input.abort("Attempt is no longer active");
				} catch {}
				return { status: "rejected_replaced_attempt" };
			}
			const existing = pending.get(input.providerRequestId);
			if (existing && existing.interactionId) {
				return {
					status: "pending",
					callbackToken: existing.callbackToken,
					interactionId: existing.interactionId,
					expiresAt: existing.expiresAt,
				};
			}
			const ttlMs = Math.max(1, input.ttlMs ?? defaultTtlMs);
			const expiresAtMs = now() + ttlMs;
			const expiresAt = new Date(expiresAtMs).toISOString();
			const callbackToken = crypto.randomUUID();
			const entry: PendingCallbackEntry = {
				providerRequestId: input.providerRequestId,
				callbackToken,
				method: input.method,
				summary: input.summary,
				expiresAt,
				expiresAtMs,
				respond: input.respond,
				abort: input.abort,
			};
			pending.set(input.providerRequestId, entry);
			entry.timer = setTimeout(() => {
				expireEntry(entry, "Native provider approval request expired");
			}, ttlMs);
			entry.timer.unref?.();

			const payload = buildNativeProviderApprovalInteraction({
				workItemId: options.workItemId,
				attemptId: options.attemptId,
				provider: options.provider,
				providerRequestId: input.providerRequestId,
				callbackToken,
				method: input.method,
				summary: input.summary,
				targetUserId: options.targetUserId,
				expiresAt,
			});
			try {
				const created = await options.createInteraction(payload);
				if (
					closed ||
					replaced ||
					pending.get(input.providerRequestId) !== entry ||
					now() >= entry.expiresAtMs
				) {
					entry.interactionId = created.id;
					entry.interactionVersion = created.version;
					expireEntry(
						entry,
						replaced
							? "Attempt was replaced"
							: "Native provider approval request expired",
					);
					return { status: "rejected_replaced_attempt" };
				}
				entry.interactionId = created.id;
				entry.interactionVersion = created.version;
				return {
					status: "pending",
					callbackToken,
					interactionId: created.id,
					expiresAt,
				};
			} catch (error) {
				expireEntry(entry, "Failed to surface approval under Decisions");
				return { status: "failed", error: String(error) };
			}
		},

		deliver(input: {
			attemptId: string;
			providerRequestId: string;
			callbackToken: string;
			interactionId?: string;
			responseId: string;
			decision: ProviderApprovalDecision;
		}): DeliverProviderDecisionResult {
			const key = deliveryKey(input.providerRequestId, input.callbackToken);
			const prior = delivered.get(key);
			if (prior) {
				if (prior.decision === input.decision) {
					return { status: "already_delivered", decision: prior.decision };
				}
				return {
					status: "conflict",
					reason:
						"Provider request was already resolved with a different decision",
				};
			}
			if (input.attemptId !== options.attemptId || replaced || closed) {
				return { status: "rejected_replaced_attempt" };
			}
			const entry = pending.get(input.providerRequestId);
			if (
				!entry ||
				entry.callbackToken !== input.callbackToken ||
				(input.interactionId &&
					entry.interactionId &&
					entry.interactionId !== input.interactionId)
			) {
				return { status: "missing_callback" };
			}
			if (now() >= entry.expiresAtMs) {
				expireEntry(entry, "Native provider approval request expired");
				return { status: "expired" };
			}
			pending.delete(input.providerRequestId);
			if (entry.timer) clearTimeout(entry.timer);
			entry.timer = undefined;
			const sent = entry.respond(input.decision);
			if (!sent) {
				return { status: "missing_callback" };
			}
			delivered.set(key, {
				responseId: input.responseId,
				decision: input.decision,
				deliveredAt: now(),
			});
			return { status: "delivered", decision: input.decision };
		},

		expirePending(): number {
			let expired = 0;
			const current = now();
			for (const entry of [...pending.values()]) {
				if (current >= entry.expiresAtMs) {
					expireEntry(entry, "Native provider approval request expired");
					expired++;
				}
			}
			return expired;
		},

		async pollResponses(): Promise<DeliverProviderDecisionResult[]> {
			this.expirePending();
			if (closed || replaced || !options.getInteraction) return [];
			const results: DeliverProviderDecisionResult[] = [];
			for (const entry of [...pending.values()]) {
				if (!entry.interactionId) continue;
				const lookup = await options
					.getInteraction(entry.interactionId)
					.catch(() => null);
				if (!lookup) continue;
				if (
					lookup.request.state === "expired" ||
					lookup.request.state === "cancelled"
				) {
					expireEntry(entry, `Decisions request ${lookup.request.state}`);
					results.push({ status: "expired" });
					continue;
				}
				if (lookup.request.state === "resolved") {
					const lastResponse = lookup.responses?.at(-1);
					const decision = lastResponse
						? parseDecisionResponseToApproval(lastResponse)
						: null;
					if (!lastResponse || !decision) {
						expireEntry(
							entry,
							"Decisions response had no valid approval choice",
						);
						results.push({ status: "missing_callback" });
						continue;
					}
					results.push(
						this.deliver({
							attemptId: options.attemptId,
							providerRequestId: entry.providerRequestId,
							callbackToken: entry.callbackToken,
							interactionId: entry.interactionId,
							responseId: lastResponse.id,
							decision,
						}),
					);
				}
			}
			return results;
		},

		close(reason: "attempt_replaced" | "attempt_ended"): void {
			if (closed) return;
			closed = true;
			if (reason === "attempt_replaced") replaced = true;
			const message =
				reason === "attempt_replaced"
					? "Attempt was replaced"
					: "Attempt ended";
			for (const entry of [...pending.values()]) {
				expireEntry(entry, message);
			}
		},
	};
}

export type LaneProviderRequestBridge = ReturnType<
	typeof createLaneProviderRequestBridge
>;
