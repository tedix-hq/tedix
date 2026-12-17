import {
	ListWorkActivityInputSchema,
	ListWorkActivityResultSchema,
} from "@tedix/api-contract/schemas/work-activity";
import {
	ListWorkCliProjectionInputSchema,
	ListWorkCliProjectionResultSchema,
	WorkCheckpointProjectionInputSchema,
	WorkCheckpointProjectionSchema,
	WorkEvidenceCliLedgerInputSchema,
	WorkAttemptCliProjectionInputSchema,
	WorkCliEventInputSchema,
	ListWorkAttemptCliProjectionResultSchema,
	ListWorkEvidenceCliProjectionResultSchema,
	ListWorkEventCliProjectionResultSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import {
	ListWorkRecoveryProjectionInputSchema,
	ListWorkRecoveryProjectionResultSchema,
} from "@tedix/api-contract/schemas/work-factory-projections";
import {
	WorkItemVerificationInputSchema,
	WorkItemVerificationResultSchema,
} from "@tedix/api-contract/schemas/work-item-verification";
import {
	ListWorkInteractionCliInboxInputSchema,
	ListWorkInteractionCliInboxResultSchema,
} from "@tedix/api-contract/schemas/work-interactions";
import {
	TriageAgentTurnInputSchema,
	TriageResultSchema,
	LabelAgentReplyInputSchema,
	LabelAgentReplyResultSchema,
	RequestAgentReplyDraftInputSchema,
	RequestAgentReplyDraftResultSchema,
} from "@tedix/api-contract/schemas/agent-turn-triage";
import {
	McpNativeBootstrapSchema,
	McpNativeDescriptorSchema,
} from "@tedix/api-contract/schemas/mcp-native-transport";
import * as z from "zod";
import { normalizeCodeResult } from "./code-result";
import { errorText } from "./format-trace-inspect";
import { workErrorReason } from "./work-error";
import {
	boundedWorkWrite,
	WorkWriteClientBug,
	workWriteLengthBug,
	workWriteSchemas,
} from "./work-write";
import { cachedAttemptId } from "./work-identity";
import type { WorkContext } from "./work";
import { retryRead } from "./read-retry";
import { parseServerResponse } from "./server-response";
import { NATIVE_DESCRIPTOR_CACHE_TTL_MS } from "./native-bootstrap-cache";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { OUTPUT_READ_RESPONSE_BYTES } from "./home-client-native-scope";
import type { NativeToolContext } from "./work";
import type { BoardError, BoardResult } from "./work-identity";

/**
 * Detect an error envelope returned (not thrown) through native transport.
 *
 * Two distinct shapes reach here and BOTH must be caught, because a board list
 * that misses one renders it as an empty board — the caller then concludes there
 * is no work when the truth is "your arguments were rejected":
 *
 * 1. The oRPC contract error: a top-level string `code` plus (`defined` or a
 *    4xx/5xx `status`). A successful board payload never carries a string `code`.
 * 2. The MCP gateway's own rejection envelope, `{ ok: false, error: "<text>" }`,
 *    which is what an input-validation failure actually looks like. It carries no
 *    `code`, no `status` and no `defined`, so shape 1 cannot see it; without
 *    this, an over-limit `--limit` or an unknown project prints "No work items."
 */
export function boardErrorFromValue(value: unknown): BoardError | undefined {
	if (!isRecord(value)) return undefined;
	const retryAfter =
		typeof value.retryAfter === "number" &&
		Number.isFinite(value.retryAfter) &&
		value.retryAfter >= 0
			? value.retryAfter
			: undefined;
	if (value.ok === false) {
		const text =
			typeof value.error === "string"
				? value.error
				: typeof value.message === "string"
					? value.message
					: undefined;
		return {
			...(retryAfter !== undefined ? { retryAfter } : {}),
			...(typeof value.status === "number" ? { status: value.status } : {}),
			code: "GATEWAY_REJECTED",
			reason: workErrorReason(value),
			message: text ?? "gateway rejected the call",
		};
	}
	const code = typeof value.code === "string" ? value.code : undefined;
	const status = typeof value.status === "number" ? value.status : undefined;
	const message = typeof value.message === "string" ? value.message : undefined;
	const isError =
		code !== undefined &&
		(value.defined === true || (status !== undefined && status >= 400));
	if (!isError) return undefined;
	return {
		...(retryAfter !== undefined ? { retryAfter } : {}),
		...(code ? { code } : {}),
		reason: workErrorReason(value),
		...(status !== undefined ? { status } : {}),
		...(isRecord(value.data) ? { data: value.data } : {}),
		message: message ?? code ?? "board error",
	};
}

/** A native command owns one deadline and a snapshot of the selected context. */
interface NativeCommand {
	protocolSequence: object;
	deadlineAt: number;
	callDeadlineAt?: number;
	/** How long a resolved callable is reused; defaults to the descriptor TTL. */
	resolutionTtlMs?: number;
	context?: z.infer<typeof McpNativeBootstrapSchema>;
	/** The bootstrap came from the local cache, not this command's get_info. */
	contextFromCache?: boolean;
	/** Native tool names recorded with the cached bootstrap. */
	tools?: Record<string, string>;
}
export const nativeCommands = new WeakMap<NativeToolContext, NativeCommand>();
const WORK_RESPONSE_BYTES = 4 * 1024 * 1024;
const CLI_PROJECTION_SCHEMAS: Record<
	string,
	{ input: z.ZodType; output: z.ZodType }
> = {
	"agentTurnTriage/triage": {
		input: TriageAgentTurnInputSchema,
		output: TriageResultSchema,
	},
	"agentTurnTriage/labelReply": {
		input: LabelAgentReplyInputSchema,
		output: LabelAgentReplyResultSchema,
	},
	"agentTurnTriage/requestReplyDraft": {
		input: RequestAgentReplyDraftInputSchema,
		output: RequestAgentReplyDraftResultSchema,
	},
	"workItems/listCliProjection": {
		input: ListWorkCliProjectionInputSchema,
		output: ListWorkCliProjectionResultSchema,
	},
	"workItems/listRecoveryProjection": {
		input: ListWorkRecoveryProjectionInputSchema,
		output: ListWorkRecoveryProjectionResultSchema,
	},
	"workItems/getCheckpointProjection": {
		input: WorkCheckpointProjectionInputSchema,
		output: WorkCheckpointProjectionSchema,
	},
	"workItems/listAttemptCliProjection": {
		input: WorkAttemptCliProjectionInputSchema,
		output: ListWorkAttemptCliProjectionResultSchema,
	},
	"workItems/listEvidenceCliProjection": {
		input: WorkEvidenceCliLedgerInputSchema,
		output: ListWorkEvidenceCliProjectionResultSchema,
	},
	"workItems/listEventCliProjection": {
		input: WorkCliEventInputSchema,
		output: ListWorkEventCliProjectionResultSchema,
	},
	"workItems/listActivity": {
		input: ListWorkActivityInputSchema,
		output: ListWorkActivityResultSchema,
	},
	"workItems/getItemVerificationOutcomes": {
		input: WorkItemVerificationInputSchema,
		output: WorkItemVerificationResultSchema,
	},
	"workInteractions/listCliInboxProjection": {
		input: ListWorkInteractionCliInboxInputSchema,
		output: ListWorkInteractionCliInboxResultSchema,
	},
};
export const WORK_NATIVE_ENDPOINTS: Record<string, string> = {
	list_deck_cards: "attention/listDeckCards",
	get_deck_card: "attention/getDeckCard",
	decide_deck_card: "attention/decideDeckCard",
	list_decided_for_you: "workInteractions/listDecidedForYou",
	snooze_work_interactions: "workInteractions/snooze",
	list_feed_for_you: "attention/listFeedForYou",
	list_members: "members/listMembers",
	get_member: "members/getMember",
	list_roles: "members/listRoles",
	list_capability_scopes: "members/listCapabilityScopes",
	list_permissions: "members/listPermissions",
	get_project_portfolio: "projects/getPortfolio",
	get_os_output: "osWorkspaces/outputs/get",
	get_os_output_history: "osWorkspaces/outputs/history",
	list_rules: "rules/list",
	get_rule: "rules/get",
	list_domains: "memoryGraph/listDomains",
	get_memory_health_findings: "memoryGraph/healthFindings",
	find_similar_decisions: "memoryGraph/graph/similarDecisions",
	list_provider_event_subscriptions: "providerEvents/list",
	get_provider_event_subscription: "providerEvents/get",
	disable_provider_event_subscription: "providerEvents/disable",
	reconcile_provider_event_subscription: "providerEvents/reconcile",
	list_role_templates: "roleTemplates/list",
	copy_platform_role_template: "roleTemplates/copyPlatform",
	apply_role_template: "roleTemplates/apply",
	record_agent_decision: "decisionGraph/recordAgentDecision",
	record_agent_decision_outcome: "decisionGraph/recordAgentDecisionOutcome",
	list_agent_decisions: "decisionGraph/listAgentDecisions",
	triage_agent_turn: "agentTurnTriage/triage",
	choose_work_tool: "agentTurnTriage/chooseTool",
	label_agent_reply: "agentTurnTriage/labelReply",
	request_agent_reply_draft: "agentTurnTriage/requestReplyDraft",
	report_work_agent_session_status: "workAgentSessions/report",
	reconcile_runner_usage: "workAgentSessions/reconcileRunnerUsage",
	report_dispatcher_health: "dispatcherHealth/report",
	report_runner_throughput: "dispatcherHealth/reportRunnerThroughput",
	list_dispatcher_health: "dispatcherHealth/list",
	get_supervisor_activity: "dispatcherHealth/getSupervisorActivity",
	get_runner_rules: "dispatcherHealth/getRunnerRules",
	get_skills_for_mcp: "skills/getForMcp",
	get_runner_policy: "dispatcherHealth/getRunnerPolicy",
	list_runner_policy_revisions: "dispatcherHealth/listRunnerPolicyRevisions",
	set_runner_policy: "dispatcherHealth/setRunnerPolicy",
	get_provider_key_spend: "dispatcherHealth/getProviderKeySpend",
	test_provider_key: "dispatcherHealth/testProviderKey",
	test_runner_gateway: "dispatcherHealth/testRunnerGateway",
	claim_machine_tool_calls: "machines/claimToolCalls",
	list_machines: "machines/list",
	list_machine_tool_calls: "machines/listToolCalls",
	read_machine_tool_call: "machines/readToolCall",
	get_capability_tree: "capabilities/tree",
	get_capability_coverage: "capabilities/coverage",
	list_unmapped_capability_entities: "capabilities/unmapped",
	list_work_item_cli_rows: "workItems/listCliProjection",
	get_agent_scorecard: "workItems/getAgentScorecard",
	get_attempt_outcome_summary: "workItems/getAttemptOutcomeSummary",
	get_lead_time: "workItems/getLeadTime",
	accept_work_item: "workItems/accept",
	add_work_item_comment: "workItems/addComment",
	edit_comment: "workItems/editComment",
	delete_comment: "workItems/deleteComment",
	add_work_case_comment: "workItems/addCaseComment",
	append_work_attempt_steps: "workItems/appendAttemptSteps",
	send_work_attempt_message: "workItems/sendAttemptMessage",
	stop_work_attempt: "workItems/stopAttempt",
	pause_work_attempt: "workItems/pauseAttempt",
	resume_work_attempt: "workItems/resumeAttempt",
	attach_work_case_item: "workItems/attachCaseWorkItem",
	detach_work_case_item: "workItems/detachCaseWorkItem",
	restore_work_filing: "workItems/restoreFiling",
	authorize_owned_channel: "workItems/authorizeOwnedChannel",
	cancel_work_interaction: "workInteractions/cancel",
	cancel_work_items: "workItems/cancel",
	mark_work_item_duplicate: "workItems/markDuplicate",
	open_historical_work_check: "workItems/openHistoricalCheck",
	complete_work_item: "workItems/complete",
	decide_escalated_work_review: "workItems/decideEscalatedReview",
	create_work_case: "workItems/createCase",
	ack_work_interaction_delivery: "workInteractions/ackDelivery",
	record_reply_draft_delivery: "workInteractions/recordDraftDelivery",
	create_work_interaction: "workInteractions/create",
	create_work_items: "workItems/create",
	decide_work_approval: "workApprovals/decide",
	get_work_admission_specification: "workItems/getAdmissionSpecification",
	get_work_case: "workItems/getCase",
	get_work_fleet_control_tower: "workFleet/getControlTower",
	get_work_graph_health: "workItems/getWorkGraphHealth",
	get_work_interaction: "workInteractions/get",
	get_work_item_checkpoint: "workItems/getCheckpointProjection",
	get_work_item_readiness: "workItems/getReadiness",
	match_work_rules: "workItems/matchRules",
	get_work_items_by_id: "workItems/getById",
	grant_work_lane_attempt: "workItems/grantLaneAttempt",
	heartbeat_work_attempt: "workItems/heartbeatAttempt",
	issue_work_attempt_provider_credential:
		"workItems/issueAttemptProviderCredential",
	list_undelivered_work_interaction_responses:
		"workInteractions/listUndelivered",
	list_ready_work: "workScheduler/listReady",
	list_work_approval_audit: "workApprovals/listAudit",
	list_work_approvals: "workApprovals/listInbox",
	list_work_attempt_cli_rows: "workItems/listAttemptCliProjection",
	list_work_queue_readiness: "workItems/listReadinessProjection",
	list_recovery_projection: "workItems/listRecoveryProjection",
	list_work_budget_envelopes: "workItems/listBudgetEnvelopes",
	list_work_cases: "workItems/listCases",
	list_work_item_comments: "workItems/listComments",
	list_work_event_cli_rows: "workItems/listEventCliProjection",
	list_work_evidence_cli_rows: "workItems/listEvidenceCliProjection",
	list_work_interaction_audit: "workInteractions/listAudit",
	list_work_interaction_cli_rows: "workInteractions/listCliInboxProjection",
	list_work_interaction_outbox: "workInteractions/listOutbox",
	list_work_item_attempts: "workItems/listAttempts",
	list_work_item_events: "workItems/listEvents",
	list_activity: "workItems/listActivity",
	get_work_item_verification_outcomes: "workItems/getItemVerificationOutcomes",
	wait_work_item: "workItems/wait",
	list_work_evidence: "workItems/listEvidence",
	list_work_items: "workItems/list",
	list_work_resource_pools: "workItems/listResourcePools",
	plan_work_execution_clusters: "workScheduler/planClusters",
	propose_work_approval: "workApprovals/propose",
	put_work_budget_envelope: "workItems/putBudgetEnvelope",
	put_work_resource_pool: "workItems/putResourcePool",
	replace_work_admission_specification:
		"workItems/replaceAdmissionSpecification",
	report_attempt_repository_inspection:
		"workItems/reportAttemptRepositoryInspection",
	respond_work_interaction: "workInteractions/respond",
	revoke_owned_channel: "workItems/revokeOwnedChannel",
	settle_work_attempt: "workItems/settleAttempt",
	start_work_attempt: "workItems/startAttempt",
	submit_work_evidence: "workItems/submitEvidence",
	update_work_case: "workItems/updateCase",
	reopen_epic: "workItems/reopenCase",
	move_epic: "workItems/moveCase",
	update_work_item_specification: "workItems/updateSpecification",
	set_work_item_parent: "workItems/setParent",
	add_relation: "workItems/addRelation",
	remove_work_relation: "workItems/removeRelation",
};

function nativeOptions(ctx: NativeToolContext) {
	const state = nativeCommands.get(ctx);
	if (!state) throw new Error("Work native command context is missing");
	ctx.signal?.throwIfAborted();
	if (Date.now() >= (state.callDeadlineAt ?? state.deadlineAt))
		throw new Error("Work native command deadline exceeded");
	return {
		retryable: false,
		protocolSequence: state.protocolSequence,
		deadlineAt: state.callDeadlineAt ?? state.deadlineAt,
		maxResponseBytes: WORK_RESPONSE_BYTES,
		...(ctx.signal ? { signal: ctx.signal } : {}),
	};
}

function usableDescriptor(value: unknown) {
	const descriptor = McpNativeDescriptorSchema.parse(value);
	const freshness = descriptor.schemaFreshness;
	if (
		!descriptor.eligible ||
		!descriptor.authorized ||
		!freshness.source ||
		!freshness.sourceRef ||
		!freshness.sourceHash ||
		!freshness.syncedAt ||
		!Number.isFinite(Date.parse(freshness.syncedAt))
	)
		throw new Error(
			"Work native descriptor is denied, ineligible or has no current schema provenance",
		);
	return descriptor;
}

function bootstrapCacheKey(ctx: NativeToolContext): string | undefined {
	if (!ctx.bootstrapCache || !ctx.mcpUrl) return undefined;
	return [
		ctx.mcpUrl,
		ctx.nativeCacheScope ?? ctx.workspace,
		ctx.organizationId ?? "",
	].join("|");
}

/** Validate a gateway bootstrap answer, fresh or cached, for this command. */
function checkedBootstrap(
	ctx: NativeToolContext,
	info: Record<string, unknown>,
) {
	const bootstrap = McpNativeBootstrapSchema.parse({
		nativeContext: info.nativeContext,
		nativeCatalog: info.nativeCatalog,
	});
	const gatewayOrg = bootstrap.nativeContext?.organizationId;
	if (!bootstrap.nativeContext || bootstrap.nativeCatalog.status !== "usable")
		throw new Error(
			`Work native catalog unavailable for organization ${gatewayOrg ?? "(unidentified)"}: the gateway for workspace ${ctx.workspace} does not expose authorized catalog search/describe routes, which the CLI needs to resolve Work tools such as list_work_item_cli_rows. Configure authorized native routes for this credential. No Code Mode fallback is available.`,
		);
	if (ctx.organizationId !== undefined && gatewayOrg !== ctx.organizationId)
		throw new Error(
			`Work native gateway organization mismatch: workspace ${ctx.workspace} expects organization ${ctx.organizationId}, but the gateway answered for ${gatewayOrg}. Run \`tedix login --workspace ${ctx.workspace}\` against the matching gateway.`,
		);
	if (
		usableDescriptor(bootstrap.nativeCatalog.search).endpoint !==
			"catalog/search" ||
		usableDescriptor(bootstrap.nativeCatalog.describe).endpoint !==
			"catalog/describe"
	)
		throw new Error("Native catalog endpoint mismatch");
	return bootstrap;
}

export async function nativeBootstrap(ctx: NativeToolContext) {
	const state = nativeCommands.get(ctx)!;
	if (state.context) return state.context;
	if (!ctx.mcpUrl)
		throw new Error("Work native transport requires the selected gateway");
	const key = bootstrapCacheKey(ctx);
	const cached = key ? ctx.bootstrapCache!.read(key) : undefined;
	if (cached) {
		try {
			state.context = checkedBootstrap(ctx, cached.bootstrap);
			state.contextFromCache = true;
			state.tools = cached.tools;
			return state.context;
		} catch {
			ctx.bootstrapCache!.forget(key!);
		}
	}
	const info = await ctx.client.callTool("get_info", {}, nativeOptions(ctx));
	if (!isRecord(info)) throw new Error("Malformed native gateway bootstrap");
	state.context = checkedBootstrap(ctx, info);
	state.contextFromCache = false;
	state.tools = {};
	if (key)
		ctx.bootstrapCache!.write(key, {
			bootstrap: {
				nativeContext: info.nativeContext,
				nativeCatalog: info.nativeCatalog,
			},
			tools: {},
		});
	return state.context;
}

/** Remember the native tool a callable resolved to, beside the cached bootstrap. */
function recordNativeTool(
	ctx: NativeToolContext,
	callable: string,
	name: string,
) {
	const state = nativeCommands.get(ctx)!;
	const key = bootstrapCacheKey(ctx);
	if (!key || !state.context || state.tools?.[callable] === name) return;
	state.tools = { ...state.tools, [callable]: name };
	const cached = ctx.bootstrapCache!.read(key);
	if (cached)
		ctx.bootstrapCache!.write(key, {
			...cached,
			tools: { ...cached.tools, ...state.tools },
		});
}

/** Drop a cached bootstrap that failed to resolve; the next read fetches it fresh. */
function forgetCachedBootstrap(ctx: NativeToolContext): boolean {
	const state = nativeCommands.get(ctx)!;
	const key = bootstrapCacheKey(ctx);
	if (!state.contextFromCache || !key) return false;
	ctx.bootstrapCache!.forget(key);
	state.context = undefined;
	state.contextFromCache = false;
	state.tools = {};
	return true;
}

/**
 * Validate a result against the live output schema before retaining or
 * publishing it. Fields the schema does not declare are ignored: the API can
 * return a new field before the tool's schema is synced.
 */
function validateNativeOutput(
	callable: string,
	schema: unknown,
	value: unknown,
): void {
	if (!isRecord(schema)) throw new Error("Native Work schema is absent");
	// Zod's converter rejects unsupported schemas instead of silently ignoring them.
	parseServerResponse(
		z.fromJSONSchema(schema),
		value,
		`Native Work schema validation failed: the ${callable} response`,
	);
}

/** Name each refused field as `path: message`, never the raw issue array. */
function refusalText(error: z.ZodError): string {
	return error.issues
		.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
		.join("; ");
}

/** Refuse an input the live tool schema rejects, naming each field. */
function validateNativeInput(
	callable: string,
	schema: unknown,
	input: Record<string, unknown>,
): void {
	if (!isRecord(schema)) throw new Error("Native Work schema is absent");
	const result = z.fromJSONSchema(schema).safeParse(input);
	if (result.success) return;
	let contractDiffers = false;
	const problems = result.error.issues.map((issue) => {
		const path = issue.path.join(".");
		if (issue.code === "unrecognized_keys") {
			contractDiffers = true;
			const fields = issue.keys.map((key) => (path ? `${path}.${key}` : key));
			return `the server does not accept ${fields.join(", ")}`;
		}
		const sent = issue.path.reduce<unknown>(
			(value, key) =>
				typeof value === "object" && value !== null
					? (value as Record<PropertyKey, unknown>)[key]
					: undefined,
			input,
		);
		if (issue.code === "invalid_type" && path && sent === undefined) {
			contractDiffers = true;
			return `the server requires ${path}`;
		}
		return `${path || "input"}: ${issue.message}`;
	});
	throw new Error(
		`Native Work schema validation failed for ${callable}: ${problems.join("; ")}${contractDiffers ? ". The server's tool may be newer than this CLI; run `tedix update` and retry." : ""}`,
	);
}

/** Explain why a catalog row cannot be called, keeping the row's scope details. */
function catalogRowRefusal(
	ctx: NativeToolContext,
	callable: string,
	row: unknown,
): string {
	if (!isRecord(row)) return `Native Work callable ${callable} is malformed`;
	const scopes = (value: unknown) =>
		Array.isArray(value)
			? value.filter((s): s is string => typeof s === "string")
			: [];
	const missing = scopes(row.missingScopes);
	const required = scopes(row.requiredScopes);
	const login = `run \`tedix login --workspace ${ctx.workspace}\` with a login that grants them.`;
	if (required.length === 0 && missing.length === 0)
		return `Native Work callable ${callable} is not authorized for this login; ${login}`;
	const needs = required.length > 0 ? ` needs ${required.join(", ")};` : "";
	const lacks =
		missing.length > 0
			? ` this login is missing ${missing.join(", ")}`
			: " this login does not grant them";
	return `Native Work callable ${callable}${needs}${lacks}; ${login}`;
}

function isNativeSchemaError(error: unknown): boolean {
	const message =
		isRecord(error) && typeof error.message === "string"
			? error.message
			: errorText(error);
	const status = isRecord(error) ? error.status : undefined;
	return (
		/schema|invalid.?params|validation|unknown tool|tool.*not found|method not found/i.test(
			message,
		) &&
		(status === undefined ||
			(typeof status === "number" && status >= 400 && status < 500))
	);
}

function invalidateNativeResolution(ctx: NativeToolContext, callable: string) {
	const key = bootstrapCacheKey(ctx);
	const entry = key ? ctx.bootstrapCache!.read(key) : undefined;
	if (!key || !entry) return;
	const resolutions = { ...entry.resolutions };
	delete resolutions[callable];
	ctx.bootstrapCache!.write(key, { ...entry, resolutions });
}

/** Resolve an exact configured callable; the catalog's native name is the wire identity. */
export async function boardCall(
	ctx: NativeToolContext,
	callable: string,
	args: Record<string, unknown>,
	destructiveApprovalReason?: string,
	sendDeadline?: () => number,
): Promise<BoardResult> {
	const input = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
	const state = nativeCommands.get(ctx)!;
	state.callDeadlineAt = Math.min(
		state.deadlineAt,
		Date.now() + ctx.client.getTimeoutMs(),
	);
	try {
		const expectedEndpoint =
			WORK_NATIVE_ENDPOINTS[callable.slice(callable.indexOf(".") + 1)];
		if (!expectedEndpoint) throw new Error("Unknown typed Work endpoint");
		const projectionSchema = CLI_PROJECTION_SCHEMAS[expectedEndpoint];
		const isWrite = workWriteSchemas(expectedEndpoint).length > 0;
		const projectionInput = projectionSchema?.input.safeParse(input);
		if (
			projectionInput &&
			!projectionInput.success &&
			(!isWrite ||
				projectionInput.error.issues.some(
					(issue) => issue.code !== "too_big" || issue.origin !== "string",
				))
		)
			throw projectionInput.error;
		const dot = callable.indexOf(".");
		const resolve = async () => {
			const bootstrap = await nativeBootstrap(ctx);
			const key = bootstrapCacheKey(ctx);
			const entry = key ? ctx.bootstrapCache!.read(key) : undefined;
			const cached = entry?.resolutions?.[callable];
			const catalogHash = cached
				? JSON.stringify(bootstrap.nativeCatalog)
				: undefined;
			const cachedResolution =
				!!cached &&
				cached.catalogHash === catalogHash &&
				cached.at <= Date.now() &&
				Date.now() - cached.at <
					(state.resolutionTtlMs ?? NATIVE_DESCRIPTOR_CACHE_TTL_MS);
			const search = usableDescriptor(bootstrap.nativeCatalog.search);
			const describe = usableDescriptor(bootstrap.nativeCatalog.describe);
			// Check the deadline before starting either read. If a second
			// nativeOptions() throws while building the array, Promise.all never
			// observes the first call's rejection and the worker can exit.
			const catalogOptions = nativeOptions(ctx);
			const [result, detail] = cachedResolution
				? [{ results: [cached!.row] }, cached!.detail]
				: await Promise.all([
						ctx.client.callTool(
							search.name,
							{
								query: callable.slice(dot + 1),
								namespace: callable.slice(0, dot),
								limit: 100,
								includeOutputSchema: true,
							},
							catalogOptions,
						),
						ctx.client.callTool(describe.name, { callable }, catalogOptions),
					]);
			if (!isRecord(result) || !Array.isArray(result.results))
				throw new Error("Malformed native Work catalog search");
			const matches = result.results.filter(
				(row: unknown) => isRecord(row) && row.callable === callable,
			);
			if (matches.length !== 1)
				throw new Error(
					`Native Work callable ${callable} is absent or ambiguous`,
				);
			const row = matches[0];
			if (!isRecord(row) || row.authorized !== true)
				throw new Error(catalogRowRefusal(ctx, callable, row));
			const selected = usableDescriptor(row.native);
			if (!expectedEndpoint || selected.endpoint !== expectedEndpoint)
				throw new Error("Native Work endpoint mismatch");
			if (
				!isRecord(detail) ||
				detail.callable !== callable ||
				detail.authorized !== true
			)
				throw new Error("Native Work catalog description mismatch");
			const descriptor = usableDescriptor(detail.native);
			if (JSON.stringify(selected) !== JSON.stringify(descriptor))
				throw new Error("Native Work descriptor changed during resolution");
			if (
				!isRecord(detail.schemaFreshness) ||
				detail.schemaFreshness.source !== descriptor.schemaFreshness.source ||
				detail.schemaFreshness.sourceHash !==
					descriptor.schemaFreshness.sourceHash ||
				detail.schemaFreshness.sourceRef !==
					descriptor.schemaFreshness.sourceRef ||
				detail.schemaFreshness.syncedAt !== descriptor.schemaFreshness.syncedAt
			)
				throw new Error("Native Work described schema provenance mismatch");
			const toolUpdatedAt = detail.schemaFreshness.toolUpdatedAt;
			// The API deploys ahead of CLI releases, so the live schemas decide what
			// a call looks like; the contract bundled with this CLI does not. A row
			// saved after its schema sync (updatedAt also moves for metadata) is
			// trusted only when its schema is generated from the endpoint it calls.
			if (
				typeof toolUpdatedAt === "string" &&
				(!Number.isFinite(Date.parse(toolUpdatedAt)) ||
					(Date.parse(toolUpdatedAt) >
						Date.parse(descriptor.schemaFreshness.syncedAt!) &&
						(descriptor.schemaFreshness.source !== "orpc" ||
							descriptor.schemaFreshness.sourceRef !== descriptor.endpoint)))
			)
				throw new Error(
					`Native Work schema provenance for ${callable} cannot be verified: the tool changed after its schema sync and is not generated from ${descriptor.endpoint}`,
				);
			if (!isRecord(detail.parameters))
				throw new Error("Native Work schema is absent");
			// Prove the output schema is supported before invoking a mutation.
			if (!isRecord(row.outputSchema))
				throw new Error("Native Work output schema is absent");
			z.fromJSONSchema(row.outputSchema);
			if (!cachedResolution && key && entry) {
				// Other commands may have resolved another callable during our reads.
				const latest = ctx.bootstrapCache!.read(key);
				const current =
					latest &&
					JSON.stringify(latest.bootstrap) === JSON.stringify(entry.bootstrap)
						? latest
						: entry;
				ctx.bootstrapCache!.write(key, {
					...current,
					resolutions: {
						...current.resolutions,
						[callable]: {
							at: Date.now(),
							catalogHash:
								catalogHash ?? JSON.stringify(bootstrap.nativeCatalog),
							row,
							detail,
						},
					},
				});
			}
			return {
				descriptor,
				detail: {
					...detail,
					parameters: detail.parameters,
					outputSchema: row.outputSchema,
				},
			};
		};
		const resolveFresh = async () => {
			try {
				return await resolve();
			} catch (error) {
				// Cache repair shares the current read slice and command deadline.
				if (Date.now() >= (state.callDeadlineAt ?? state.deadlineAt))
					throw error;
				if (!forgetCachedBootstrap(ctx)) throw error;
				return resolve();
			}
		};
		let resolved: Awaited<ReturnType<typeof resolve>>;
		if (expectedEndpoint === "workItems/startAttempt") {
			const deadlineAt = state.callDeadlineAt;
			const budgetMs = Math.max(1, deadlineAt - Date.now());
			try {
				resolved = await retryRead(
					async (timeoutMs) => {
						state.callDeadlineAt = Math.min(deadlineAt, Date.now() + timeoutMs);
						return resolveFresh();
					},
					{
						operation: "work.claim-discovery",
						budgetMs,
						attemptMs: Math.min(20_000, budgetMs / 3),
						signal: ctx.signal,
						// Each slice is capped at the command deadline.
						deadlineRetry: false,
					},
				);
			} finally {
				state.callDeadlineAt = deadlineAt;
			}
		} else resolved = await resolveFresh();
		const { descriptor, detail } = resolved;
		if (!isRecord(detail.parameters))
			throw new Error("Native Work schema is absent");
		await boundedWorkWrite(
			expectedEndpoint,
			input,
			z.fromJSONSchema(detail.parameters),
			async (fields) => {
				const id = typeof input.id === "string" ? input.id : input.workItemId;
				const attemptId =
					typeof input.attemptId === "string"
						? input.attemptId
						: typeof id === "string" && "attemptStore" in ctx
							? cachedAttemptId(ctx as WorkContext, id)
							: null;
				if (typeof id !== "string" || !attemptId)
					throw new WorkWriteClientBug(
						Object.keys(fields).join(", "),
						"full text needs this session's cached Attempt for evidence",
					);
				const origin =
					process.env.TEDIX_OS_URL?.trim() || "https://os.tedix.dev";
				const uri = new URL(`/work/items/${id}?attempt=${attemptId}`, origin)
					.href;
				const result = await boardCall(ctx, "work.submit_work_evidence", {
					id,
					attemptId,
					claimKey: "cli_write_overflow",
					kind: "text",
					uri,
					mediaType: "application/json",
					label: "Full CLI Work write text",
					metadata: { endpoint: expectedEndpoint, fields },
				});
				if (result.error)
					throw new WorkWriteClientBug(
						Object.keys(fields).join(", "),
						`could not preserve full text: ${result.error.message}`,
					);
				if (!isRecord(result.value) || typeof result.value.id !== "string")
					throw new WorkWriteClientBug(
						Object.keys(fields).join(", "),
						"evidence submission returned no record ID",
					);
				return `${uri}#evidence-${result.value.id}`;
			},
		);
		validateNativeInput(callable, detail.parameters, input);
		if (isWrite) projectionSchema?.input.parse(input);
		recordNativeTool(ctx, callable, descriptor.name);
		const callOptions = {
			...nativeOptions(ctx),
			// Only the resolved tool gets the send budget. Bootstrap, catalog
			// reads and any overflow evidence keep their own command bounds.
			...(sendDeadline && { sendDeadline }),
			...(expectedEndpoint === "osWorkspaces/outputs/get" ||
			expectedEndpoint === "osWorkspaces/outputs/history"
				? {
						responseProfile: "output-read" as const,
						maxResponseBytes: OUTPUT_READ_RESPONSE_BYTES,
					}
				: {}),
		};
		const value = destructiveApprovalReason
			? await ctx.client.callToolWithDestructiveApproval(
					descriptor.name,
					input,
					destructiveApprovalReason,
					callOptions,
				)
			: await ctx.client.callTool(descriptor.name, input, callOptions);
		if (isRecord(value) && value.__tedix_truncated === true)
			return {
				value: undefined,
				error: {
					code: "RESULT_TRUNCATED",
					message: "Native Work response is incomplete; narrow or paginate",
				},
			};
		const error = boardErrorFromValue(value);
		if (error) {
			const lengthBug = workWriteLengthBug(value);
			if (lengthBug) throw lengthBug;
			if (isNativeSchemaError(error)) invalidateNativeResolution(ctx, callable);
			return { value, error };
		}
		nativeOptions(ctx);
		if (expectedEndpoint === "attention/decideDeckCard") {
			const decision = normalizeCodeResult(value).value;
			// The advertised schema describes successful saves. Let the command
			// report an unsaved decision before validating against that schema.
			if (!isRecord(decision) || decision.saved !== true) return { value };
		}
		validateNativeOutput(callable, detail.outputSchema, value);
		// The bundled projection names the fields this CLI reads; a field the
		// server added since this release is ignored instead of refused.
		if (projectionSchema)
			parseServerResponse(
				projectionSchema.output,
				value,
				`The ${callable} response`,
			);
		return { value };
	} catch (caught) {
		const error = workWriteLengthBug(caught) ?? caught;
		if (isNativeSchemaError(error)) invalidateNativeResolution(ctx, callable);
		return {
			value: undefined,
			error: {
				message:
					error instanceof z.ZodError ? refusalText(error) : errorText(error),
				reason: workErrorReason(error),
				...(isRecord(error) && typeof error.code === "string"
					? { code: error.code }
					: {}),
				...(isRecord(error) &&
				typeof error.retryAfter === "number" &&
				Number.isFinite(error.retryAfter) &&
				error.retryAfter >= 0
					? { retryAfter: error.retryAfter }
					: {}),
				...(isRecord(error) && typeof error.status === "number"
					? { status: error.status }
					: {}),
			},
		};
	}
}

/** Resolve a configured canonical tool through the same tenant/schema/native checks as Work. */
export async function callConfiguredNativeTool(
	ctx: NativeToolContext,
	callable: string,
	input: Record<string, unknown>,
	options: { withOrganization?: boolean } = {},
): Promise<unknown> {
	nativeCommands.set(ctx, {
		protocolSequence: {},
		deadlineAt: Date.now() + ctx.client.getTimeoutMs(),
	});
	// The gateway answers for one organization; tools that take an
	// organizationId get that ID instead of one the caller guessed.
	const organizationId = options.withOrganization
		? (await nativeBootstrap(ctx)).nativeContext?.organizationId
		: undefined;
	if (options.withOrganization && !organizationId)
		throw new Error("The gateway did not report which organization it serves");
	const result = await boardCall(
		ctx,
		callable,
		organizationId ? { organizationId, ...input } : input,
	);
	if (result.error)
		throw Object.assign(new Error(result.error.message), result.error);
	return result.value;
}
