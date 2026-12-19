import { isRecord } from "@tedix/api-contract/utils/is-record";
import { osApi } from "@/lib/api";
import { CONNECT_FLOW_KEY } from "@/lib/connections-messages";

export interface ConnectionFlow {
	nonce: string;
	appId: string;
	effectiveScope: "tenant" | "user";
	connectionInstanceId?: string;
	/**
	 * The staged connect ticket. Only the person who staged it can redeem it,
	 * once, over their own signed-in session; a consent return without it
	 * never completes a connection.
	 */
	ticket?: string;
}

/**
 * Stage the ticket before persisting the flow in the window that will
 * receive the consent return.
 */
export async function stageConnectTicket(flow: ConnectionFlow): Promise<void> {
	const staged = await osApi.connections.stageConnectTicket({
		appId: flow.appId,
		scope: flow.effectiveScope,
		...(flow.connectionInstanceId
			? { connectionInstanceId: flow.connectionInstanceId }
			: {}),
	});
	flow.ticket = staged.ticket;
}

/** Store the flow where the consent return will read it; false when denied. */
export function keepConnectionFlow(
	target: Window,
	flow: ConnectionFlow,
): boolean {
	try {
		target.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
		return true;
	} catch {
		return false;
	}
}

/** Consume only the correlation written before this popup left our origin. */
export function takeConnectionFlow(): ConnectionFlow | null {
	try {
		const stored = window.sessionStorage.getItem(CONNECT_FLOW_KEY);
		window.sessionStorage.removeItem(CONNECT_FLOW_KEY);
		if (!stored) return null;
		const flow = JSON.parse(stored) as Partial<ConnectionFlow> | null;
		if (
			typeof flow?.nonce === "string" &&
			flow.nonce.length > 0 &&
			typeof flow.appId === "string" &&
			flow.appId.length > 0 &&
			(flow.effectiveScope === "tenant" || flow.effectiveScope === "user") &&
			(flow.ticket === undefined || typeof flow.ticket === "string")
		)
			return flow as ConnectionFlow;
	} catch {
		// An absent or unreadable flow cannot complete another caller's request.
	}
	return null;
}

/**
 * Redeem the staged ticket over this person's own signed-in session. Resolves
 * to the failure reason, or null once the connection is complete.
 */
export async function redeemConnectionFlow(
	flow: ConnectionFlow,
): Promise<
	| "ticket_missing"
	| "ticket_rejected"
	| "grant_unverified"
	| "account_identity_mismatch"
	| null
> {
	if (!flow.ticket) return "ticket_missing";
	try {
		const result = await osApi.connections.redeemConnectTicket({
			ticket: flow.ticket,
		});
		if (
			result.appId !== flow.appId ||
			result.scope !== flow.effectiveScope ||
			result.connectionInstanceId !== (flow.connectionInstanceId ?? null)
		)
			return "ticket_rejected";
		if (flow.connectionInstanceId && !result.recorded)
			return "grant_unverified";
		return null;
	} catch (error) {
		if (
			flow.connectionInstanceId &&
			isRecord(error) &&
			error.code === "CONFLICT" &&
			isRecord(error.data)
		) {
			const { reason } = error.data;
			if (
				reason === "account_identity_mismatch" ||
				reason === "grant_unverified"
			)
				return reason;
		}
		return "ticket_rejected";
	}
}

/**
 * Finish a connection the provider returned to this page. The grant is stored
 * only here, over this person's own signed-in session, and only for the
 * person who started the connection. Resolves to the failure reason, or null.
 */
export async function settleOutboundConnection(input: {
	state: string;
	code?: string;
	iss?: string;
	error?: string;
}): Promise<string | null> {
	try {
		const result = await osApi.connections.settleOutboundOAuth(input);
		return result.status === "success"
			? null
			: (result.reason ?? "connection_failed");
	} catch {
		return "settle_rejected";
	}
}
