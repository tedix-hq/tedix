import type { CallToolResult } from "@modelcontextprotocol/server";
import { POPPY_SCOPES } from "@tedix/api-contract/schemas/personal-agent-session";
import {
	PoppyApprovalSchema,
	type PoppyOperationOutcome,
	type PoppyOperationPrincipal,
	type PoppyOperationResponse,
} from "@tedix/api-contract/schemas/personal-agent-operation";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import {
	resolveToolTrustLabel,
	TOOL_TRUST_META_KEY,
} from "@tedix/mcp-shared/content-sanitize";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { contentFreeMcpException, createMcpLogger } from "../log";
import { stripDestructiveApprovalArgs } from "./destructive-approval-schema";
import {
	type ApprovalContext,
	type ApprovalTool,
	approvalArgsHash,
	approvalFailure,
	type DestructiveApprovalOptions,
	reportApprovalEvidence,
} from "./governance";
import { getToolPaymentPolicy } from "./payments-policy";
import type { AppTool, ServerContext } from "./server-context";

const log = createMcpLogger("mcp.personal_agent_operation");
export const POPPY_APPROVAL_META_KEY = "personalagentprotocol.org/approval";
const RETRY_AFTER_SECONDS = "5";

/** What the edge verified about this request, before any tool runs. */
export interface PersonalAgentOperationRequest {
	organizationId: string;
	tools: ReadonlySet<string>;
	/** The request declares operations version 3. */
	declared: boolean;
	/** Absent for an unidentified visitor. */
	principal?: PoppyOperationPrincipal;
	/** An approved action may have started and has no recorded answer. */
	outcomeUnknown?: boolean;
	/** The operation belongs to an account this Session is not signed in to. */
	accountRequired?: boolean;
}

/** One tool call's claim, set when its approval passed every check. */
export interface PersonalAgentOperationCall {
	claim?: {
		approvalRequestId: string;
		attempt: number;
		idempotencyKey: string;
	};
	started?: boolean;
}

const requests = new WeakMap<object, PersonalAgentOperationRequest>();

export function setPersonalAgentOperationRequest(
	ctx: object,
	request: PersonalAgentOperationRequest,
): void {
	requests.set(ctx, request);
}

/**
 * Decide a call of a tool that needs an approved operation. Undefined means
 * the tool is not one; null lets the claimed action run once.
 */
export async function personalAgentOperationStage(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
): Promise<CallToolResult | null | undefined> {
	const request = agent.ctx && requests.get(agent.ctx);
	if (!request?.tools.has(tool.toolId)) return undefined;
	const call = options?.personalAgentOperation;
	const transport = tool.config?.transport;
	// Only these calls carry the idempotency key to the system that acts, and
	// Code Mode could repeat an action when it replays a program.
	if (
		!call ||
		(transport !== "external" && transport !== "mcp") ||
		getToolPaymentPolicy(tool as AppTool)
	)
		return approvalFailure(
			`"${tool.toolId}" is not available here. Nothing was changed.`,
		);
	if (!request.principal || !request.declared)
		return approvalFailure(
			`"${tool.toolId}" needs the user's approval of the exact terms, through version 3 of the operations extension. Declare it in Poppy-Extensions in an identified Session. Nothing was changed.`,
		);
	const args = stripDestructiveApprovalArgs(
		tool as AppTool,
		options.args ?? {},
	);
	const approval = PoppyApprovalSchema.safeParse(
		options.extra?._meta?.[POPPY_APPROVAL_META_KEY],
	);
	// Until the API answers, an approved action may already have been claimed.
	if (approval.success) request.outcomeUnknown = true;
	const result = await agent.apiClient!.osTenant.personalAgentOperation({
		organizationId: request.organizationId,
		appId: agent.appId!,
		toolId: tool.toolId,
		toolConfigHash: await sha256Hex(JSON.stringify(tool.config ?? {})),
		arguments: JSON.parse(JSON.stringify(args)),
		principal: request.principal,
		...(approval.success ? { approval: approval.data } : {}),
	});
	if (result.status === "outcome_unknown") return unknownOutcome(request);
	if (result.status === "perform") {
		call.claim = result;
		reportApprovalEvidence(options, {
			kind: "personal_agent_operation",
			approverId: `personal_agent:${request.principal.clientId}`,
			approvedAt: result.approvedAt,
			approvalRequestId: result.approvalRequestId,
			boundArgsHash: await approvalArgsHash(options.args),
			singleUse: true,
			reason:
				result.approver === "user"
					? "The personal agent says its user approved the exact terms."
					: "The personal agent approved the exact terms on its user's instruction.",
		});
		return null;
	}
	request.outcomeUnknown = false;
	switch (result.status) {
		case "answered":
			return {
				...(result.response as CallToolResult),
				_meta: {
					[TOOL_TRUST_META_KEY]: resolveToolTrustLabel({
						transport,
						sensitiveData: (tool as AppTool).sensitiveData,
					}),
				},
			};
		case "account_required":
			request.accountRequired = true;
			return approvalFailure(
				"This operation belongs to an account. Sign in to it to approve the operation. Nothing was changed.",
			);
		case "not_offered":
			return approvalFailure(
				`"${tool.toolId}" is not available right now. Nothing was changed.`,
			);
		case "approval_required":
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: `Not done yet. This needs approval: ${result.action}`,
					},
				],
				structuredContent: { operation: result.operation },
			};
	}
}

/** The refusal is a question to the user, not a denied call. */
export function asksForOperationApproval(result: CallToolResult): boolean {
	return (
		result.isError === true &&
		isRecord(result.structuredContent) &&
		isRecord(result.structuredContent.operation)
	);
}

/** Send the operation's own idempotency key with the action it claimed. */
export function forPersonalAgentOperation(
	agent: ServerContext,
	call: PersonalAgentOperationCall,
): ServerContext {
	if (!call.claim) return agent;
	call.started = true;
	return { ...agent, operationIdempotencyKey: call.claim.idempotencyKey };
}

/**
 * Run a tool call and record how its claimed operation ended before the caller
 * hears about it. Without a recorded answer the outcome stays unknown, so the
 * personal agent repeats the same approval instead of asking for a new one.
 */
export function runPersonalAgentOperation(
	agent: ServerContext,
	run: (call: PersonalAgentOperationCall) => Promise<CallToolResult>,
): Promise<CallToolResult> {
	const request = requests.get(agent.ctx);
	if (!request) return run({});
	const settled = settleOperation(agent, request, run);
	// The action goes on, and is recorded, when the response times out first.
	agent.ctx.waitUntil(settled.catch(() => undefined));
	return settled;
}

async function settleOperation(
	agent: ServerContext,
	request: PersonalAgentOperationRequest,
	run: (call: PersonalAgentOperationCall) => Promise<CallToolResult>,
): Promise<CallToolResult> {
	const call: PersonalAgentOperationCall = {};
	let result: CallToolResult | undefined;
	let failure: unknown;
	try {
		result = await run(call);
	} catch (error) {
		failure = error;
	}
	if (!call.claim) {
		if (result) return result;
		// Asking for an approval, or checking one, changed nothing by itself.
		throw failure;
	}
	const outcome = operationOutcome(call, result);
	const answer =
		outcome === "performed" || outcome === "refused" ? result : undefined;
	try {
		const { settled } =
			await agent.apiClient.osTenant.personalAgentOperationSettle({
				organizationId: request.organizationId,
				appId: agent.appId,
				approvalRequestId: call.claim.approvalRequestId,
				attempt: call.claim.attempt,
				outcome,
				principal: request.principal!,
				...(answer ? { response: repeatableResponse(answer) } : {}),
			});
		if (settled && answer) {
			request.outcomeUnknown = false;
			return answer;
		}
	} catch (error) {
		log.error("Operation outcome was not recorded", {
			event: "personal_agent_operation.settle_failed",
			appId: agent.appId,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	}
	return unknownOutcome(request);
}

function operationOutcome(
	call: PersonalAgentOperationCall,
	result: CallToolResult | undefined,
): PoppyOperationOutcome {
	if (!call.started) return "not_started";
	if (!result) return "unknown";
	if (!result.isError) return "performed";
	const error = result._meta?.["tedix/error"];
	if (!isRecord(error)) return "unknown";
	if (error.upstreamAnswered === true) return "refused";
	const { status } = error;
	if (typeof status !== "number" || status < 400 || status >= 500)
		return "unknown";
	// The system asks to be called again later and did nothing.
	if (status === 425 || status === 429) return "not_started";
	// A conflict on a repeated key can mean the first request is still running.
	if (status === 408 || (status === 409 && call.claim!.attempt > 1))
		return "unknown";
	return "refused";
}

function repeatableResponse(result: CallToolResult): PoppyOperationResponse {
	return JSON.parse(
		JSON.stringify({
			content: result.content.flatMap((part) =>
				part.type === "text" ? [{ type: "text", text: part.text }] : [],
			),
			structuredContent: result.structuredContent,
			isError: result.isError,
		}),
	);
}

function unknownOutcome(
	request: PersonalAgentOperationRequest,
): CallToolResult {
	request.outcomeUnknown = true;
	return approvalFailure(
		"The approved action was started and its outcome is not known yet. Send the same approval again; do not approve a new operation.",
	);
}

/**
 * Set the HTTP status the protocol asks for. A response already streaming its
 * notifications keeps its status and carries the same text in the result.
 */
export function personalAgentOperationResponse(
	ctx: object,
	response: Response,
	hostname: string,
): Response {
	const request = requests.get(ctx);
	if (
		!request ||
		response.headers.get("Content-Type")?.includes("text/event-stream")
	)
		return response;
	if (request.accountRequired) {
		const headers = new Headers(response.headers);
		headers.set(
			"WWW-Authenticate",
			buildWwwAuthenticate(hostname, undefined, undefined, POPPY_SCOPES.mcp),
		);
		return new Response(response.body, { status: 401, headers });
	}
	if (!request.outcomeUnknown) return response;
	const headers = new Headers(response.headers);
	headers.set("Retry-After", RETRY_AFTER_SECONDS);
	return new Response(response.body, { status: 503, headers });
}
