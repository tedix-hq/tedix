import { CALLER_TRUST_HEADER } from "@tedix/mcp-shared/auth/caller-trust";
import { BrowserTakeoverStatusSchema } from "@tedix/api-contract/schemas/tedi-browser-policy";
import type { GuestBrowserTakeoverInput } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { sessionKeyFromTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";

export function isSameBrowserTakeover(
	previous: TediApprovalRequest,
	next: {
		orgId: string;
		tediId: string;
		actionType: string;
		payload: Record<string, unknown>;
	},
): boolean {
	return (
		previous.orgId === next.orgId &&
		previous.tediId === next.tediId &&
		previous.actionType === "browser.live_view_takeover" &&
		next.actionType === previous.actionType &&
		previous.payload?.kind === "browser_live_view_takeover" &&
		next.payload.kind === previous.payload.kind &&
		typeof next.payload.sessionId === "string" &&
		next.payload.sessionId === previous.payload.sessionId
	);
}

/** Whether the handoff started in a workspace chat, which has its own browser. */
export function isWorkspaceTakeover(
	approval: Pick<TediApprovalRequest, "payload">,
): boolean {
	return typeof approval.payload?.workspaceBrowserKey === "string";
}

/**
 * Read a workspace handoff in the tedi object its chat used. The read closes
 * the browser once the request has ended. Callers acting for a person check
 * their workspace access first.
 */
export async function readWorkspaceTakeover(
	env: CloudflareEnv,
	approval: { id: string; orgId: string },
	tedi: { id: string; isolateAgentId: string | null } | undefined,
) {
	const { WORKSPACE_RUNTIME } = env as unknown as {
		WORKSPACE_RUNTIME?: {
			readBrowserTakeover(
				isolateAgentId: string,
				input: GuestBrowserTakeoverInput,
			): Promise<unknown>;
		};
	};
	if (!WORKSPACE_RUNTIME || !tedi?.isolateAgentId) return null;
	return BrowserTakeoverStatusSchema.parse(
		await WORKSPACE_RUNTIME.readBrowserTakeover(tedi.isolateAgentId, {
			tediId: tedi.id,
			organizationId: approval.orgId,
			approvalRequestId: approval.id,
		}),
	);
}

/** Close the browser of a workspace handoff that has ended, or throw to retry. */
export async function closeWorkspaceTakeover(
	env: CloudflareEnv,
	approval: TediApprovalRequest,
	tedi: {
		id: string;
		isolateAgentId: string | null;
		organizationId: string | null;
	},
): Promise<void> {
	if (tedi.organizationId !== approval.orgId)
		throw new Error("Invalid browser takeover owner");
	const status = await readWorkspaceTakeover(env, approval, tedi);
	if (!status || status.status === "pending" || status.sameSession)
		throw new Error("The workspace handoff's browser is still open");
}

export function browserTakeoverWakeRequest(
	approval: TediApprovalRequest,
	tedi: { slug: string; organizationId: string | null },
	domain: string,
): Request | null {
	if (
		approval.actionType !== "browser.live_view_takeover" ||
		approval.status !== "approved"
	)
		return null;
	const payload = approval.payload;
	if (
		payload?.kind !== "browser_live_view_takeover" ||
		tedi.organizationId !== approval.orgId
	)
		throw new Error("Invalid browser takeover owner");
	// Workspace handoffs end with their browser. They do not wake Home.
	if (typeof payload.workspaceBrowserKey === "string") return null;
	const sessionKey =
		typeof payload.sessionKey === "string"
			? payload.sessionKey
			: typeof payload.conversationId === "string"
				? sessionKeyFromTediConversationId({
						conversationId: payload.conversationId,
						tediRef: tedi.slug,
					})
				: null;
	if (!sessionKey)
		throw new Error("Browser takeover has no originating session");
	return new Request("https://tedi/hooks/inject", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Tedix-Host": `${tedi.slug}.tedi.${domain}`,
			"X-Service-Binding": "true",
			[CALLER_TRUST_HEADER]: "member",
		},
		body: JSON.stringify({
			session_key: sessionKey,
			client_request_id: `browser-takeover:${approval.id}:approved`,
			async: true,
			metadata: {
				source: "browser_takeover_approval",
				approvalRequestId: approval.id,
				workItemId: payload.workItemId,
			},
			text: `The operator approved browser takeover ${approval.id}. Call get_browser_takeover_status with this approvalRequestId; continue the original task only if continuationReady is true, using the same browser session.`,
		}),
	});
}
