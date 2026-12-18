import { ConversationFacet } from "./conversation-facet";
import {
	inspectExistingPiFacet,
	piRecoveryFailureCode,
} from "./pi-recovery-diagnostic";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function inspectPiRecovery(
	host: Pick<RuntimeRequestHost, "dynamicAgents">,
	request: Request,
	url: URL,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (request.method !== "GET")
		return new Response("Method Not Allowed", { status: 405 });
	if (!(await adminAuthorized()))
		return new Response("Forbidden", { status: 403 });
	try {
		return Response.json(
			await inspectExistingPiFacet({
				sessionKey: url.searchParams.get("sessionKey") ?? "",
				operationId: url.searchParams.get("operationId") ?? undefined,
				has: (name) => host.dynamicAgents.has(ConversationFacet, name),
				get: (name) => host.dynamicAgents.get(ConversationFacet, name),
			}),
		);
	} catch (error) {
		const code = piRecoveryFailureCode(error);
		console.error(`[tedi.pi.recovery] Diagnostic read unavailable: ${code}`);
		return Response.json({ ok: false, error: code }, { status: 503 });
	}
}

export async function restartAgent(
	host: Pick<RuntimeRequestHost, "ctx" | "state">,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized())) {
		return new Response(
			JSON.stringify({ error: "Forbidden", message: "Admin endpoint" }),
			{ status: 403, headers: { "Content-Type": "application/json" } },
		);
	}
	// Abort AFTER this response flushes (microtask) so the caller gets a
	// clean 200; the reset then drops the in-memory instance and the next
	// turn re-instantiates from the deployed bundle.
	queueMicrotask(() => {
		try {
			(host.ctx as DurableObjectState).abort("admin restart");
		} catch {
			/* abort may throw as it tears down; that's expected */
		}
	});
	return Response.json({
		ok: true,
		restarted: true,
		slug: host.state.slug,
	});
}
