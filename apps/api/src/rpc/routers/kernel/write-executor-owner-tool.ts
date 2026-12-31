import {
	type ApprovalEditableField,
	type ApproverEditsRecord,
	ApproverEditsRecordSchema,
} from "@tedix/api-contract/schemas/approval-edits";
import {
	CMS_DRAFT_PREVIEW_SITE_META_KEY,
	unwrapCallToolResult,
} from "@tedix/mcp-shared/tool-result";
import { errorMessage } from "@tedix/worker-kit/error-message";
import {
	isWorkCreateTool,
	MAX_ADDITIONAL_WORK_ITEMS,
} from "./work-create-tool";
import {
	CODE_MODE_TOOL_NAME,
	codeModeReplayLookupParams,
	type KernelWriteTransport,
	parseCodeModeCatalog,
} from "./write-codemode";
import {
	boundedError,
	listUpstreamTools,
	mcpCall,
	mcpContentText,
	mcpHost,
	reportedWriteFailure,
	type McpTool,
	type ToolCallResult,
} from "./write-executor-mcp";
import {
	replayToolBaseName,
	resolveReplayCatalogEntry,
	resolveReplayTool,
} from "./write-executor-replay";
import {
	type KernelWriteExecutionResult,
	type KernelWriteExecutorTimings,
	type WriteExecutorEnv,
} from "./write-executor";

export const HOME_TOOL_WRITE_KIND = "home_tool_write";

/**
 * Server-stored approval payload for a Home tool write. Created by the
 * proposal side (kernel-runtime.ts) and the ONLY input the executor accepts.
 */
export interface HomeToolWritePayload {
	kind: typeof HOME_TOOL_WRITE_KIND;
	/** Resolved provider slug (e.g. "globex-tedix"). */
	appSlug: string;
	toolName: string;
	args: Record<string, unknown>;
	organizationId: string;
	homeRunId: string;
	conversationId: string;
	initiatedByUserId: string | null;
	/** Starting agent for apply-time access checks; the receipt stays approver-bound. */
	initiatedByAgentPrincipalId?: string;
	/**
	 * `initiatedByUserId` asked for this write in their own session, so it may
	 * use their own connected account. Absent when an agent carried their id.
	 */
	startedByPerson?: true;
	/** Missing on pre-Code-Mode approvals and therefore normalized to direct. */
	transport?: KernelWriteTransport;
	connectionBinding?: string;
	/**
	 * Inputs the approver may change. An approval with changes rewrites `args`
	 * in the same update that approves it, so execution still reads only the
	 * stored payload.
	 */
	editableFields?: ApprovalEditableField[];
	approverEdits?: ApproverEditsRecord;
	/**
	 * Further Work items the same approval creates, each as its own call after
	 * `args`. Only the Work-creation tool carries them.
	 */
	additionalArgs?: Record<string, unknown>[];
}

/** Structural guard for an approval payload of kind "home_tool_write". */
export function parseHomeToolWritePayload(
	value: unknown,
): HomeToolWritePayload | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const payload = value as Record<string, unknown>;
	if (payload.kind !== HOME_TOOL_WRITE_KIND) return null;
	const appSlug = payload.appSlug;
	const toolName = payload.toolName;
	const organizationId = payload.organizationId;
	const homeRunId = payload.homeRunId;
	const conversationId = payload.conversationId;
	if (
		typeof appSlug !== "string" ||
		appSlug.length === 0 ||
		typeof toolName !== "string" ||
		toolName.length === 0 ||
		typeof organizationId !== "string" ||
		organizationId.length === 0 ||
		typeof homeRunId !== "string" ||
		homeRunId.length === 0 ||
		typeof conversationId !== "string" ||
		conversationId.length === 0
	) {
		return null;
	}
	const args = payload.args;
	if (!args || typeof args !== "object" || Array.isArray(args)) return null;
	const initiatedByUserId =
		typeof payload.initiatedByUserId === "string" &&
		payload.initiatedByUserId.length > 0
			? payload.initiatedByUserId
			: null;
	const initiatedByAgentPrincipalId =
		!initiatedByUserId &&
		typeof payload.initiatedByAgentPrincipalId === "string" &&
		payload.initiatedByAgentPrincipalId.length > 0
			? payload.initiatedByAgentPrincipalId
			: undefined;
	const transport = payload.transport;
	if (
		transport !== undefined &&
		transport !== "direct" &&
		transport !== "codemode"
	) {
		return null;
	}
	const connectionBinding = payload.connectionBinding;
	if (
		connectionBinding !== undefined &&
		(typeof connectionBinding !== "string" ||
			!/^[0-9a-f]{64}$/.test(connectionBinding))
	)
		return null;
	const edits = ApproverEditsRecordSchema.safeParse(payload.approverEdits);
	if (payload.approverEdits !== undefined && !edits.success) return null;
	const extras = payload.additionalArgs;
	if (
		extras !== undefined &&
		(!Array.isArray(extras) ||
			extras.length > MAX_ADDITIONAL_WORK_ITEMS ||
			!isWorkCreateTool(toolName) ||
			extras.some(
				(extra) => !extra || typeof extra !== "object" || Array.isArray(extra),
			))
	)
		return null;
	return {
		...(edits.success ? { approverEdits: edits.data } : {}),
		...(extras?.length
			? { additionalArgs: extras as Record<string, unknown>[] }
			: {}),
		kind: HOME_TOOL_WRITE_KIND,
		appSlug,
		toolName,
		args: args as Record<string, unknown>,
		organizationId,
		homeRunId,
		conversationId,
		initiatedByUserId,
		...(initiatedByAgentPrincipalId ? { initiatedByAgentPrincipalId } : {}),
		...(initiatedByUserId && payload.startedByPerson === true
			? { startedByPerson: true as const }
			: {}),
		...(transport ? { transport } : {}),
		...(connectionBinding !== undefined ? { connectionBinding } : {}),
	};
}

/**
 * The human who resolved an approval, or undefined for a policy or machine
 * resolution. `resolvedBy` stores either `user:<sub>` or a bare subject.
 */
export function approvingUserId(
	resolvedBy: string | null | undefined,
): string | undefined {
	if (!resolvedBy || resolvedBy === "policy") return undefined;
	const userId = resolvedBy.replace(/^user:/, "");
	return userId.length > 0 ? userId : undefined;
}

/** The stored call behind an owner tool approval (`mcp.tool_call` rows). */
export interface OwnerToolCallReplay {
	/** Original requester for receipt matching when the approver acts on an agent call. */
	approvalRequesterUserId?: string;
	/** Gateway host to replay on (the organization's own gateway for `connect`). */
	appSlug: string;
	/** Native wire name of the tool on that gateway. */
	toolId: string;
	target?: Record<string, unknown>;
	args: Record<string, unknown>;
	organizationId: string;
	initiatedByUserId: string;
}

/**
 * Execute the one gateway call an owner approved, exactly as stored. The
 * gateway re-checks the approval receipt for this exact call on the way
 * (`com.tedix/approvalRequestId`), the requester's and approver's membership,
 * and consumes the approval; here the tool is re-validated upstream first.
 *
 * Re-validation reads the gateway's own catalog. A programmatic caller's
 * `tools/list` on a Code Mode gateway is the compact surface, so the stored
 * native tool is looked up through Code Mode discovery there and matched by
 * the wire name the gateway reports (`native.name`): the same name for a call
 * parked on that gateway, or its source-qualified suffix for a `connect`
 * request replayed on the organization gateway. A gateway without Code Mode
 * lists its whole catalog, where the stored name is matched directly.
 * Never throws.
 */
export async function executeApprovedOwnerToolCall(args: {
	env: WriteExecutorEnv;
	payload: OwnerToolCallReplay;
	approvalRequestId: string;
	verifiedConnectionExecute?: boolean;
	verifiedConnectionAdmin?: boolean;
	verifiedHumanBearerToken?: string;
	timings?: KernelWriteExecutorTimings;
}): Promise<KernelWriteExecutionResult & { cmsDraftPreviewSite?: string }> {
	const { env, payload } = args;
	const timings = args.timings ?? {};
	const since = (startedAt: number) => Date.now() - startedAt;
	if (!env.MCP_SERVICE || !env.MCP_URL) {
		return {
			ok: false,
			error: "MCP service binding is not configured",
			retryable: true,
		};
	}
	try {
		const host = mcpHost(env.MCP_URL, payload.appSlug);
		const revalidateStartedAt = Date.now();
		const listed = await listUpstreamTools(
			env,
			host,
			payload.organizationId,
			payload.initiatedByUserId,
		);
		let tool:
			| { name: string; annotations?: McpTool["annotations"] }
			| undefined = resolveReplayTool(listed.items, payload.toolId);
		if (!tool && listed.items.some((t) => t.name === CODE_MODE_TOOL_NAME)) {
			const catalog = parseCodeModeCatalog(
				await mcpCall(
					env,
					host,
					payload.organizationId,
					"tools/call",
					codeModeReplayLookupParams(replayToolBaseName(payload.toolId)),
					payload.initiatedByUserId,
				),
			);
			let entry = resolveReplayCatalogEntry(
				catalog,
				payload.toolId,
				payload.target,
			);
			if (
				!entry &&
				payload.target?.transport === "rpc" &&
				typeof payload.target.endpoint === "string"
			) {
				const renamed = parseCodeModeCatalog(
					await mcpCall(
						env,
						host,
						payload.organizationId,
						"tools/call",
						codeModeReplayLookupParams(
							replayToolBaseName(payload.toolId),
							payload.target.endpoint,
						),
						payload.initiatedByUserId,
					),
				);
				entry = resolveReplayCatalogEntry(
					renamed,
					payload.toolId,
					payload.target,
				);
			}
			if (entry?.wire)
				tool = { name: entry.wire.name, annotations: entry.annotations };
		}
		timings.revalidateMs = since(revalidateStartedAt);
		if (!tool) {
			return {
				ok: false,
				error: listed.truncated
					? `Tool "${payload.toolId}" could not be verified on ${payload.appSlug}: its tool catalog exceeded the pagination bound`
					: `Tool "${payload.toolId}" is no longer available on ${payload.appSlug}`,
				retryable: true,
			};
		}
		const callStartedAt = Date.now();
		const result = (await mcpCall(
			env,
			host,
			payload.organizationId,
			"tools/call",
			{
				name: tool.name,
				arguments: payload.args,
				_meta: {
					"com.tedix/approvalRequestId": args.approvalRequestId,
					...(payload.approvalRequesterUserId
						? {
								"com.tedix/approvalRequesterUserId":
									payload.approvalRequesterUserId,
							}
						: {}),
					...(payload.target?.sensitiveDataEgress
						? {
								"com.tedix/sensitiveDataEgress":
									payload.target.sensitiveDataEgress,
							}
						: {}),
				},
			},
			payload.initiatedByUserId,
			undefined,
			undefined,
			undefined,
			args.verifiedConnectionExecute,
			args.verifiedConnectionAdmin,
			args.verifiedHumanBearerToken,
		)) as ToolCallResult | null;
		timings.callMs = since(callStartedAt);
		if (!result) {
			return {
				ok: false,
				error: "Provider tool call failed (transport)",
				retryable: true,
			};
		}
		if (result.isError) {
			const text = mcpContentText(result.content);
			const security = result._meta?.["com.tedix/security"] as
				| { denialReason?: string; rateLimit?: { retryAfterSeconds?: number } }
				| undefined;
			const wait =
				security?.denialReason === "tool_rate_limited"
					? security.rateLimit?.retryAfterSeconds
					: undefined;
			return {
				ok: false,
				error: boundedError(text ?? result.content ?? result),
				...(result._meta?.["tedix/cmsCredentialFailureBeforeDispatch"] === true
					? { retryable: true, credentialFailureBeforeDispatch: true }
					: {}),
				...(typeof wait === "number" && Number.isFinite(wait) && wait > 0
					? { rateLimitRetryAfterSeconds: wait }
					: {}),
				// The gateway's own refusals (approval match, rate limiter) end with
				// this sentence: the approval stays unconsumed and nothing ran.
				...(text && /No side effect was executed/.test(text)
					? { retryable: true }
					: {}),
			};
		}
		const data = unwrapCallToolResult(result, tool.name);
		const failure = reportedWriteFailure(data);
		if (failure !== null) return { ok: false, error: boundedError(failure) };
		const site = result._meta?.[CMS_DRAFT_PREVIEW_SITE_META_KEY];
		return {
			ok: true,
			data,
			...(typeof site === "string" && { cmsDraftPreviewSite: site }),
		};
	} catch (error) {
		return {
			ok: false,
			error: boundedError(errorMessage(error)),
			retryable: true,
		};
	}
}
