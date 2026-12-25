import { ORPCError } from "@orpc/server";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import { base, type BaseContext } from "../orpc";

const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;
const UUID_LIKE =
	/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function safeToken(value: unknown): string | undefined {
	return typeof value === "string" && SAFE_TOKEN.test(value)
		? value
		: undefined;
}

function callerType(context: BaseContext): string {
	if (context.externalAgentPrincipalId) return "external_agent";
	if (context.tediId) return "tedi";
	if (context.ownerHostSessionId) return "owner_host_session";
	return context.authType ?? "anonymous";
}

/**
 * Refusals carry server-authored text. Identifiers and long tokens are
 * replaced so the reason can be logged without the ids it names.
 */
function refusalReason(message: string): string {
	return message
		.replace(UUID_LIKE, "<id>")
		.replace(/\b[A-Za-z0-9_-]{20,}\b/g, "<id>")
		.slice(0, 200);
}

function inputField(input: unknown, key: string): string | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input))
		return undefined;
	const value = (input as Record<string, unknown>)[key];
	return typeof value === "string" && value.length <= 128 ? value : undefined;
}

async function requestFacts(
	context: BaseContext,
	requestId: string,
	callerWorkItemId: string | null,
) {
	const orgId = context.organizationId;
	if (!orgId) return { request: "no_org" };
	const request = await getWorkInteraction(context.db, {
		orgId,
		interactionId: requestId,
	});
	if (!request) return { request: "missing" };
	const callerIds = new Set(
		[context.userId, context.tediId, context.externalAgentPrincipalId].filter(
			Boolean,
		),
	);
	const source = safeToken(request.metadata.source);
	const schema = safeToken(request.metadata.schema);
	return {
		request: "found",
		requestKind: request.kind,
		requestStatus: request.status,
		targetType: request.targetType,
		creatorType: request.creatorType,
		requestSource: source,
		requestSchema: schema,
		callerRelation: callerIds.has(request.targetId ?? "")
			? "target"
			: callerIds.has(request.creatorId)
				? "creator"
				: "none",
		// Where the caller most likely got this id; the server cannot see the
		// client's own history, so this names the request's own provenance.
		idSource:
			source === "work-run-block"
				? "work_run_block"
				: schema === "tedix.decision-capture.v1"
					? "session_capture"
					: !request.workItemId
						? "no_work"
						: callerWorkItemId === request.workItemId
							? "caller_work"
							: callerWorkItemId
								? "other_work"
								: "work_unscoped_caller",
		requestAgeMinutes: Math.round(
			(Date.now() - Date.parse(request.createdAt)) / 60_000,
		),
	};
}

/**
 * One `work_interaction.refused` line per FORBIDDEN Work request call: the
 * caller type and where the refused interaction id came from, so a recurring
 * refusal can be traced to the surface that hands out unreadable ids.
 */
export const logWorkInteractionRefusals = base.middleware(
	async ({ context, next, path }, input) => {
		try {
			return await next({ context });
		} catch (error) {
			if (error instanceof ORPCError && error.code === "FORBIDDEN") {
				const requestId = inputField(input, "requestId");
				const callerWorkItemId =
					context.headers.get("X-Tedix-Work-Item-Id") ?? null;
				const facts = await (
					requestId
						? requestFacts(context, requestId, callerWorkItemId)
						: Promise.resolve({ request: "none" })
				).catch(() => ({ request: "unreadable" }));
				console.warn("[workInteractions] refused", {
					event: "work_interaction.refused",
					procedure: path.join("."),
					callerType: callerType(context),
					authType: context.authType,
					membershipKind: context.userMembershipKind,
					mcpTool: safeToken(context.headers.get("X-Tedix-Mcp-Tool-Id")),
					hasCallerWorkItem: Boolean(callerWorkItemId),
					filteredByWorkItem: Boolean(inputField(input, "workItemId")),
					reason: refusalReason(error.message),
					...facts,
				});
			}
			throw error;
		}
	},
);
