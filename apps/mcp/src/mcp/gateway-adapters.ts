/**
 * The MCP gateway's ComplianceAdapter and AccountabilityAdapter.
 *
 * `check` runs the gateway's existing per-call gates (annotation assertion,
 * tier rate limit, destructive approval) and reduces what they found to the
 * shared `evaluateCall` facts, so a workspace object binding and a gateway
 * tool produce the same decision for the same call. The original gate
 * response is kept on the adapter so callers return the message clients and
 * tests already know.
 *
 * `append` stores one ChangeRecord per call that changed something or was
 * refused, through the API (one insert, no read); `needsChangeRecord` in
 * `change-record-policy.ts` decides. An applied read or liveness report is
 * returned unstored (`sequence` 0) and writes nothing — except for Work
 * tools, whose every call is recorded again now that the ledger lives in
 * the organization's log store instead of the main database. A record holds
 * arguments only as `argsHash`. The gateway picks its `id` and `recordedAt`.
 *
 * A refused call waits for its record. A call that was allowed and has run
 * does not: the write is handed to `ctx.waitUntil` and the response returns
 * at once, so the ledger adds no latency to a working tool call. Without an
 * execution context the write is awaited.
 *
 * The returned record of a background write has `sequence` 0
 * (`UNSTORED_SEQUENCE`); its stored sequence is known only when it is read
 * back with `get` or `list`. Sequence is storage order, so a background
 * write can land after a later refusal: use `recordedAt` for call order.
 *
 * A ledger outage must not take tool calls down with it. An awaited write
 * that fails or is slow returns `sequence` 0 and keeps retrying in the
 * background, where an earlier try that lands late still counts. A record
 * never confirmed is logged as `gateway_change_record_lost`; one confirmed
 * only after a failed try as `gateway_change_record_stored_after_retry`.
 * Refusal telemetry is a separate stream.
 */
import { verifiedPersonalAgent } from "@tedix/api-contract/utils/personal-agent-attribution";
import { requestPhaseTimings, timedStep } from "./phase-timings";
import type {
	CallToolResult,
	ToolAnnotations,
} from "@modelcontextprotocol/server";
import {
	evaluateCall,
	type ApprovalState,
} from "@tedix/agent-governance/compliance";
import type {
	AccountabilityAdapter,
	Actor,
	ApprovalEvidence,
	CallDescription,
	CallOutcome,
	ChangeRecord,
	ChangeRecordInput,
	ComplianceAdapter,
	ComplianceDecision,
	LedgerQuery,
} from "@tedix/agent-governance/types";
import { CHANGE_RECORD_SCHEMA_VERSION } from "@tedix/agent-governance/types";
import { hashValue } from "@tedix/agent-governance/hash";
import {
	CallRefusedError,
	guardedCall,
} from "@tedix/agent-governance/wrap-binding";
import { enforceExpectedAnnotations } from "./annotation-enforcement";
import { requireDestructiveToolApproval } from "./destructive-approval";
import { stripDestructiveApprovalArgs } from "./destructive-approval-schema";
import type { DestructiveApprovalOptions } from "./governance";
import {
	declaresSkipAppliedChangeRecord,
	needsChangeRecord,
} from "./change-record-policy";
import { INPUT_REQUIRED_META_KEY } from "./mrtr";
import type { AppTool, ServerContext } from "./server-context";
import type { ToolGatewayRouteState } from "./tool-gateway";
import {
	enforceToolRiskRateLimit,
	resolveToolRiskPolicy,
} from "./tool-risk-policy";
import { emitMcpAuditEvent, type McpEvent } from "./utils/analytics";
import { z } from "zod";

/** What the ledger needs from a request: who called, for which app, and the API. */
type LedgerContext = Partial<
	Pick<
		ServerContext,
		| "env"
		| "ctx"
		| "appId"
		| "appSlug"
		| "app"
		| "callerIdentity"
		| "personalAgentSession"
		| "traceId"
		| "apiClient"
	>
>;
type GateContext = Parameters<typeof requireDestructiveToolApproval>[0] &
	LedgerContext;
type GateTool = Parameters<typeof requireDestructiveToolApproval>[1] &
	Pick<AppTool, "inputSchema"> &
	Partial<Pick<AppTool, "meta" | "writeCapability">>;

export interface GatewayCallGates {
	agent: GateContext;
	tool: GateTool;
	annotations: ToolAnnotations | undefined;
	args: Record<string, unknown>;
	approval?: DestructiveApprovalOptions;
	/** Namespaced name for Code Mode, else the tool id. */
	toolName?: string;
	/** Request surface, for the ledger row. */
	surface?: "mcp_gateway" | "mcp_codemode" | "mcp_widget";
	/**
	 * Per-call holder shared with the transport: when an organization tool
	 * gateway diverts the call (Work 464d6b8c), the transport writes the
	 * pinned revision here and the ledger records it.
	 */
	toolGateway?: ToolGatewayRouteState;
}

/** A call refused before the gates ran, which may be before a server exists. */
export type GatewayRefusedCall = Omit<GatewayCallGates, "agent"> & {
	agent: LedgerContext;
};

export function describeGatewayCall(
	gates: GatewayCallGates | GatewayRefusedCall,
): CallDescription {
	const policy = resolveToolRiskPolicy({ meta: gates.tool.meta ?? null });
	const identity = gates.agent.callerIdentity;
	const personalAgent = verifiedPersonalAgent(gates.agent.personalAgentSession);
	const actor: Actor = {
		id:
			personalAgent?.agentId ??
			personalAgent?.clientId ??
			identity?.userId ??
			identity?.tediId ??
			identity?.clientId ??
			"anonymous",
		kind: personalAgent
			? "agent"
			: identity?.authType === "tedi"
				? "tedi"
				: identity?.authType === "service"
					? "service"
					: identity?.authType === "external_agent"
						? "agent"
						: identity?.authType === "user" || identity?.authType === "oauth"
							? "user"
							: "system",
		...(gates.agent.app?.organizationId
			? { organizationId: gates.agent.app.organizationId }
			: {}),
	};
	const approvalRequestId =
		gates.approval?.extra?._meta?.["com.tedix/approvalRequestId"];
	return {
		resource: `tool:${gates.tool.toolId}`,
		operation: gates.toolName ?? gates.tool.toolId,
		args: gates.args,
		actor,
		source: {
			surface: gates.surface ?? "mcp_gateway",
			...(personalAgent ? { personalAgentSession: personalAgent } : {}),
			...(gates.agent.traceId ? { traceId: gates.agent.traceId } : {}),
		},
		...(policy
			? { riskTier: policy.riskTier, blastRadius: policy.blastRadius }
			: {}),
		...(gates.annotations?.destructiveHint === true ||
		gates.tool.writeCapability === "destructive"
			? { destructive: true }
			: {}),
		...(typeof approvalRequestId === "string" ? { approvalRequestId } : {}),
		...(gates.tool.title ? { title: gates.tool.title } : {}),
	};
}

export class GatewayComplianceAdapter implements ComplianceAdapter {
	verifiedHomeAgentPrincipalId?: string;
	verifiedOwnerToolUserId?: string;
	/**
	 * Evidence from the approval path that let the call through. A path that
	 * consumes its approval during execution sets it then, so read it when the
	 * record is written, and only for an allowed call.
	 */
	approvalEvidence?: ApprovalEvidence;
	/** The gate response for the last refusal, in the shape clients expect. */
	failure: CallToolResult | null = null;
	constructor(private readonly gates: GatewayCallGates) {}

	async check(call: CallDescription): Promise<ComplianceDecision> {
		const context = this.gates.agent.ctx;
		return context
			? requestPhaseTimings(context).measure("policy", () =>
					this.checkCurrent(call),
				)
			: this.checkCurrent(call);
	}
	private async checkCurrent(
		call: CallDescription,
	): Promise<ComplianceDecision> {
		const { agent, tool, annotations, approval } = this.gates;
		this.failure = null;
		this.verifiedHomeAgentPrincipalId = undefined;
		this.verifiedOwnerToolUserId = undefined;
		this.approvalEvidence = undefined;
		const base = {
			riskTier: call.riskTier,
			blastRadius: call.blastRadius,
			destructive: call.destructive,
			disposition: approval?.tenantPolicyCandidate?.effect.disposition,
		};
		const annotationFailure = enforceExpectedAnnotations(
			agent,
			tool,
			annotations,
			approval?.extra,
		);
		if (annotationFailure) {
			this.failure = annotationFailure;
			return evaluateCall({
				...base,
				annotationViolation: true,
				approval: "not_required",
			});
		}
		const rateFailure = await timedStep(agent, "rate_limit", () =>
			enforceToolRiskRateLimit(agent as ServerContext, tool as AppTool),
		);
		if (rateFailure) {
			this.failure = rateFailure;
			return evaluateCall({
				...base,
				rate: {
					limited: true,
					scope: "organization_caller_app_tool",
					retryAfterSeconds: readRetryAfter(rateFailure),
				},
				approval: "not_required",
			});
		}
		const approvalFailure = await timedStep(agent, "approval", () =>
			requireDestructiveToolApproval(agent, tool, annotations, {
				...approval,
				onOwnerToolVerified: (userId) => {
					this.verifiedOwnerToolUserId = userId;
				},
				onHomeAgentVerified: (principalId) => {
					this.verifiedHomeAgentPrincipalId = principalId;
				},
				onApprovalEvidence: (evidence) => {
					this.approvalEvidence = evidence;
				},
			}),
		);
		// Evidence from a path that was later refused is not evidence.
		if (approvalFailure) this.approvalEvidence = undefined;
		let approvalState: ApprovalState;
		if (!approvalFailure) {
			approvalState =
				base.destructive || base.disposition === "ask"
					? "granted"
					: "not_required";
		} else {
			this.failure = approvalFailure;
			approvalState = approvalFailure._meta?.[INPUT_REQUIRED_META_KEY]
				? "pending"
				: "denied";
		}
		return evaluateCall({
			...base,
			rate:
				base.riskTier && base.riskTier !== "read"
					? { limited: false, scope: "organization_caller_app_tool" }
					: undefined,
			approval: approvalState,
			approvalRoute:
				agent.callerIdentity?.authType === "tedi" ? "agent" : "human",
		});
	}

	async record(
		_call: CallDescription,
		_decision: ComplianceDecision,
		_outcome: CallOutcome,
	): Promise<void> {
		// The accountability adapter owns the durable ChangeRecord; telemetry is separate.
	}
}

function readRetryAfter(result: CallToolResult): number | undefined {
	const security = result._meta?.["com.tedix/security"] as
		| { rateLimit?: { retryAfterSeconds?: number } }
		| undefined;
	return security?.rateLimit?.retryAfterSeconds;
}

/** `sequence` of a record not (yet) confirmed stored; stored rows start at 1. */
export const UNSTORED_SEQUENCE = 0;
/** Longest a caller waits for a record write, as for a refusal's record. */
const LEDGER_WRITE_TIMEOUT_MS = 3000;
/**
 * Longest one background try waits. Nobody is waiting on it, and the API
 * has taken 3–6 s to answer an append under load that it then stored.
 */
export const LEDGER_BACKGROUND_WRITE_TIMEOUT_MS = 10_000;
/**
 * Every background try ends by then, so the record is stored or logged as
 * lost before Cloudflare stops waitUntil work 30 s after the response.
 */
export const LEDGER_BACKGROUND_DEADLINE_MS = 25_000;
/**
 * Waits before each retry of a failed record write, in the background. The
 * record keeps its id, and an append of a stored id stores nothing new, so a
 * retry never duplicates.
 */
export const LEDGER_WRITE_RETRY_MS = [1000, 3000, 10_000] as const;

/** One append in flight: `stored` is the API call, `settled` whether it stored. */
interface PendingWrite {
	stored: Promise<ChangeRecord>;
	settled: Promise<boolean>;
}

const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

const errorMessage = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/** `promise`, or a rejection once `ms` pass; the timer is always cleared. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("change record write timed out")),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export interface GatewayLedgerOptions {
	/** Work usage measurement includes successful reads and liveness calls. */
	recordAllCalls?: boolean;
	/** The called tool declares `skipAppliedChangeRecord` in its policy. */
	skipAppliedChangeRecord?: boolean;
	/** The Work Item the call was about, stamped on every record it writes. */
	subject?: ChangeRecord["subject"];
	/** Digest of the policy inputs the gates judged the call by. */
	policyDigest?: string;
	/** The call's org tool-gateway holder; read at append, after execution. */
	toolGateway?: ToolGatewayRouteState;
	/**
	 * Keeps unconfirmed writes retrying after the response when the ledger
	 * context has no `ctx`, as for a refusal at the edge.
	 */
	backgroundContext?: Pick<ExecutionContext, "waitUntil">;
}

/**
 * What ran the call and which run made it, from the Worker's own release
 * metadata and the verified caller identity. Never from client input.
 */
export function gatewayChangeContext(
	agent: LedgerContext,
	policyDigest: string | undefined,
	toolGateway?: ToolGatewayRouteState,
): Pick<ChangeRecord, "environment" | "parent"> {
	const env = agent.env as
		| { GIT_SHA?: string; WORKER_VERSION?: { id?: string } }
		| undefined;
	const identity = agent.callerIdentity;
	const productSha =
		env?.GIT_SHA && env.GIT_SHA !== "unknown" ? env.GIT_SHA : undefined;
	const harness = identity?.ownerHostHarness ?? identity?.externalAgentHarness;
	const model = identity?.ownerHostModel ?? identity?.externalAgentModel;
	const environment = {
		...(productSha ? { productSha } : {}),
		...(env?.WORKER_VERSION?.id
			? { workerVersionId: env.WORKER_VERSION.id }
			: {}),
		...(harness
			? { harness }
			: identity?.authType === "tedi"
				? { harness: "tedi" }
				: {}),
		...(model ? { model } : {}),
		...(policyDigest ? { policyDigest } : {}),
		...(toolGateway?.applied
			? {
					toolGateway: {
						revisionId: toolGateway.applied.revisionId,
						version: toolGateway.applied.version,
						endpoint: toolGateway.applied.endpoint,
					},
				}
			: {}),
	};
	const runId = identity?.requestRunId ?? identity?.skillRunId;
	const rootRunId =
		identity?.requestRootRunId && identity.requestRootRunId !== runId
			? identity.requestRootRunId
			: undefined;
	const parent = {
		...(runId ? { runId } : {}),
		...(rootRunId ? { rootRunId } : {}),
	};
	return {
		...(Object.keys(environment).length ? { environment } : {}),
		...(Object.keys(parent).length ? { parent } : {}),
	};
}

/** `hashValue` of the policy inputs the gates read for this tool. */
async function gatewayPolicyDigest(
	gates: Pick<GatewayCallGates, "tool" | "annotations">,
): Promise<string> {
	return hashValue({
		riskPolicy: resolveToolRiskPolicy({ meta: gates.tool.meta ?? null }),
		annotations: gates.annotations ?? null,
		writeCapability: gates.tool.writeCapability ?? null,
	});
}

/** Same check as the stored record's `subject.id`, so a write never fails on it. */
const isUuid = (value: unknown): value is string =>
	z.uuid().safeParse(value).success;

/**
 * The Work Item a call to one of Tedix's own API tools is about, so the
 * ledger can be read by task. A `workItems/...` endpoint names the item in
 * `id`; any other API tool names it in `workItemId`. Calls that name no
 * item, or two different ones, or a list of them, get no subject.
 */
function workItemSubject(
	tool: Pick<GateTool, "config">,
	args: Record<string, unknown>,
): ChangeRecord["subject"] {
	const config = tool.config;
	if (config?.transport !== "rpc") return undefined;
	const ids = new Set<string>();
	if (
		typeof config.endpoint === "string" &&
		config.endpoint.startsWith("workItems/") &&
		isUuid(args.id)
	)
		ids.add(args.id.toLowerCase());
	if (isUuid(args.workItemId)) ids.add(args.workItemId.toLowerCase());
	const [id] = ids;
	return ids.size === 1 && id ? { kind: "work_item", id } : undefined;
}

export class GatewayAccountabilityAdapter implements AccountabilityAdapter {
	constructor(
		private readonly agent: LedgerContext,
		private readonly options: GatewayLedgerOptions = {},
	) {}

	private get client() {
		if (!this.agent.apiClient) {
			throw new Error(
				"Gateway change ledger requires an organization-scoped API client",
			);
		}
		return this.agent.apiClient.audit;
	}

	async append(input: ChangeRecordInput): Promise<ChangeRecord> {
		// The gateway names the record, so a call that ran can be answered
		// before the write lands and telemetry can cite the id either way.
		const subject = input.subject ?? this.options.subject;
		const unstored: ChangeRecord = {
			schemaVersion: CHANGE_RECORD_SCHEMA_VERSION,
			...gatewayChangeContext(
				this.agent,
				this.options.policyDigest,
				this.options.toolGateway,
			),
			...input,
			...(subject ? { subject } : {}),
			id: crypto.randomUUID(),
			sequence: UNSTORED_SEQUENCE,
			recordedAt: new Date().toISOString(),
		};
		const refused =
			input.outcome === "denied" || input.outcome === "needs_approval";
		const context = this.agent.ctx ?? this.options.backgroundContext;
		let record: ChangeRecord;
		if (
			!this.options.recordAllCalls &&
			!needsChangeRecord({
				outcome: input.outcome,
				riskTier: input.decision.riskTier,
				skipAppliedChangeRecord: this.options.skipAppliedChangeRecord === true,
			})
		) {
			record = Object.freeze(unstored);
		} else if (!refused && context) {
			context.waitUntil(this.storeWithRetry(unstored));
			record = Object.freeze(unstored);
		} else {
			const write = this.send(unstored);
			try {
				record = Object.freeze(
					await withTimeout(write.stored, LEDGER_WRITE_TIMEOUT_MS),
				);
			} catch (error) {
				if (context) {
					context.waitUntil(this.storeWithRetry(unstored, write, error));
				} else {
					this.logLost(unstored, [errorMessage(error)]);
				}
				record = Object.freeze(unstored);
			}
		}
		const { agent } = this;
		if (
			(record.outcome === "denied" || record.outcome === "needs_approval") &&
			agent.env &&
			agent.ctx &&
			agent.appId
		) {
			const event: McpEvent = {
				timestamp: record.recordedAt,
				eventType: "access_denied",
				appId: agent.appId,
				appSlug: agent.appSlug,
				organizationId: agent.app?.organizationId,
				toolName: record.operation,
				userId: agent.callerIdentity?.userId,
				clientId: agent.callerIdentity?.clientId,
				authType: agent.callerIdentity?.authType,
				traceId: agent.traceId,
				success: false,
				errorCode: record.decision.reason,
				metadata: {
					changeRecordId: record.id,
					gate: record.decision.gate,
					gateDecision:
						record.decision.verdict === "deny" ? "deny" : "needs_approval",
					gateReason: record.decision.reason,
					riskTier: record.decision.riskTier,
					blastRadius: record.decision.blastRadius,
					argsHash: record.argsHash,
					surface: record.source.surface,
				},
			};
			emitMcpAuditEvent(agent.env, event, agent.ctx.waitUntil.bind(agent.ctx));
		}
		return record;
	}
	/** Send one append. `stored` settles with the write; `settled` never rejects. */
	private send(record: ChangeRecord): PendingWrite {
		const { sequence: _unstored, ...input } = record;
		// A missing client or a synchronous throw becomes a failed write.
		const stored = (async () => this.client.appendChangeRecord(input))();
		return {
			stored,
			settled: stored.then(
				() => true,
				() => false,
			),
		};
	}

	/**
	 * Confirm the record in the background. A try that fails or outlasts
	 * `LEDGER_BACKGROUND_WRITE_TIMEOUT_MS` is retried after the waits in
	 * `LEDGER_WRITE_RETRY_MS`, but an earlier try still in flight keeps
	 * counting: whichever write the API confirms first stores the record. A
	 * busy isolate can hold an append past its timer without the API having
	 * seen it, so a late confirmation is a stored record, not a failure.
	 * Nothing runs past `LEDGER_BACKGROUND_DEADLINE_MS`. A record confirmed
	 * after a failed try is logged as `gateway_change_record_stored_after_retry`;
	 * one never confirmed is logged as `gateway_change_record_lost`.
	 */
	private async storeWithRetry(
		record: ChangeRecord,
		first?: PendingWrite,
		firstError?: unknown,
	): Promise<void> {
		const deadline = Date.now() + LEDGER_BACKGROUND_DEADLINE_MS;
		const errors: string[] = first ? [errorMessage(firstError)] : [];
		let confirmed = false;
		let confirm!: () => void;
		const anyConfirmed = new Promise<void>((resolve) => {
			confirm = resolve;
		});
		const watch = (write: PendingWrite) => {
			void write.settled.then((ok) => {
				if (ok) {
					confirmed = true;
					confirm();
				}
			});
		};
		if (first) watch(first);
		for (let attempt = first ? 1 : 0; !confirmed; attempt++) {
			if (attempt > 0) {
				const wait = LEDGER_WRITE_RETRY_MS[attempt - 1];
				if (wait === undefined || Date.now() + wait >= deadline) break;
				await Promise.race([anyConfirmed, sleep(wait)]);
				if (confirmed) break;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) break;
			const write = this.send(record);
			watch(write);
			try {
				await Promise.race([
					anyConfirmed,
					withTimeout(
						write.stored,
						Math.min(LEDGER_BACKGROUND_WRITE_TIMEOUT_MS, remaining),
					),
				]);
				confirmed = true;
			} catch (error) {
				errors.push(errorMessage(error));
			}
		}
		if (!confirmed) {
			// A try may still land in the time left before the deadline.
			const remaining = deadline - Date.now();
			if (remaining > 0) await Promise.race([anyConfirmed, sleep(remaining)]);
		}
		if (!confirmed) {
			this.logLost(record, errors);
			return;
		}
		if (errors.length === 0) return;
		console.warn(
			JSON.stringify({
				level: "warn",
				event: "gateway_change_record_stored_after_retry",
				message:
					"A gateway change record was confirmed after a slow or failed write try; the change history is complete.",
				failedTries: errors.length,
				errors,
				...this.recordFields(record),
			}),
		);
	}

	private logLost(record: ChangeRecord, errors: string[]): void {
		console.error(
			JSON.stringify({
				level: "error",
				event: "gateway_change_record_lost",
				message:
					"A gateway tool call has no confirmed change record after every try; the call was not blocked.",
				errors,
				...this.recordFields(record),
			}),
		);
	}

	private recordFields(record: ChangeRecord) {
		return {
			changeRecordId: record.id,
			recordedAt: record.recordedAt,
			organizationId: this.agent.app?.organizationId,
			appId: this.agent.appId,
			traceId: record.source.traceId,
			surface: record.source.surface,
			resource: record.resource,
			operation: record.operation,
			actorId: record.actor.id,
			outcome: record.outcome,
			gate: record.decision.gate,
			reason: record.decision.reason,
			argsHash: record.argsHash,
		};
	}

	async list(query: LedgerQuery = {}): Promise<ChangeRecord[]> {
		const records: ChangeRecord[] = [];
		let afterSequence = query.afterSequence;
		while (query.limit === undefined || records.length < query.limit) {
			const limit = Math.min(
				1000,
				query.limit === undefined ? 1000 : query.limit - records.length,
			);
			const page = await this.client.listChangeRecords({
				...query,
				afterSequence,
				limit,
			});
			for (const record of page) records.push(Object.freeze(record));
			if (page.length < limit) break;
			afterSequence = page[page.length - 1]!.sequence;
		}
		return records;
	}
	async get(id: string): Promise<ChangeRecord | null> {
		const record = await this.client.getChangeRecord({ id });
		return record ? Object.freeze(record) : null;
	}
	async export(): Promise<{ exportedAt: string; records: ChangeRecord[] }> {
		return { exportedAt: new Date().toISOString(), records: await this.list() };
	}
}

/** Record a refusal from a dispatch gate that runs before compliance admission. */
export async function recordGatewayRefusal(
	gates: GatewayRefusedCall,
	gate: ComplianceDecision["gate"],
	reason: string,
	backgroundContext?: GatewayLedgerOptions["backgroundContext"],
): Promise<ChangeRecord> {
	const call = describeGatewayCall(gates);
	const subject = workItemSubject(gates.tool, gates.args);
	return new GatewayAccountabilityAdapter(gates.agent, {
		...(subject ? { subject } : {}),
		policyDigest: await gatewayPolicyDigest(gates),
		...(backgroundContext ? { backgroundContext } : {}),
	}).append({
		resource: call.resource,
		operation: call.operation,
		actor: call.actor,
		source: call.source,
		argsHash: await hashValue(call.args),
		outcome: "denied",
		decision: {
			verdict: "deny",
			gate,
			reason,
			riskTier: call.riskTier ?? "unclassified",
			blastRadius: call.blastRadius ?? "unclassified",
		},
	});
}

async function ledgerOptions(
	gates: GatewayCallGates,
): Promise<GatewayLedgerOptions> {
	const config = gates.tool.config;
	return {
		// Classify by the owning API, including tedi aliases, rather than names
		// or caller arguments. Lowercase `workflows` is a separate domain.
		recordAllCalls:
			config?.transport === "rpc" &&
			typeof config.endpoint === "string" &&
			/^work(?:[A-Z][A-Za-z]*)?\//.test(config.endpoint),
		skipAppliedChangeRecord: declaresSkipAppliedChangeRecord(
			gates.tool.meta as Record<string, unknown> | null | undefined,
		),
		subject: workItemSubject(gates.tool, gates.args),
		policyDigest: await gatewayPolicyDigest(gates),
		...(gates.toolGateway ? { toolGateway: gates.toolGateway } : {}),
	};
}

export interface GuardedGatewayCall {
	/** The gate response to return to the client when the call was refused. */
	failure: CallToolResult | null;
	decision: ComplianceDecision;
	record: ChangeRecord;
	/** Arguments with the approval fields removed, ready for execution. */
	executionArgs: Record<string, unknown>;
	result: CallToolResult | null;
}

/**
 * check -> execute -> record for one gateway tool call. `execute` receives
 * the stripped arguments and runs only when the decision is `allow`.
 */
export async function guardGatewayCall(
	gates: GatewayCallGates,
	execute: (
		executionArgs: Record<string, unknown>,
		verifiedHomeAgentPrincipalId?: string,
		verifiedOwnerToolUserId?: string,
	) => Promise<CallToolResult>,
): Promise<GuardedGatewayCall> {
	const compliance = new GatewayComplianceAdapter(gates);
	const accountability = new GatewayAccountabilityAdapter(
		gates.agent,
		await ledgerOptions(gates),
	);
	const call = describeGatewayCall(gates);
	const executionArgs = stripDestructiveApprovalArgs(gates.tool, gates.args);
	try {
		const { result, decision, record } = await guardedCall(
			call,
			() =>
				execute(
					executionArgs,
					compliance.verifiedHomeAgentPrincipalId,
					compliance.verifiedOwnerToolUserId,
				),
			{
				compliance,
				accountability,
				approval: () => compliance.approvalEvidence,
				classify: (result) =>
					result.isError
						? { status: "not_applied", error: resultText(result) }
						: { status: "applied" },
			},
		);
		return { failure: null, decision, record, executionArgs, result };
	} catch (error) {
		if (error instanceof CallRefusedError) {
			return {
				failure: compliance.failure ?? refusalResult(error.decision),
				decision: error.decision,
				record: error.record,
				executionArgs,
				result: null,
			};
		}
		throw error;
	}
}

export interface AdmittedGatewayCall {
	verifiedHomeAgentPrincipalId?: string;
	verifiedOwnerToolUserId?: string;
	failure: CallToolResult | null;
	decision: ComplianceDecision;
	executionArgs: Record<string, unknown>;
	/** Append the ledger row once the call ran (or failed). No-op after a refusal. */
	settle(outcome: CallOutcome): Promise<ChangeRecord | null>;
}

/**
 * check -> (caller executes) -> settle, for call sites that own their own
 * execution loop. Same adapters and same decision as `guardGatewayCall`.
 */
export async function admitGatewayCall(
	gates: GatewayCallGates,
): Promise<AdmittedGatewayCall> {
	const compliance = new GatewayComplianceAdapter(gates);
	const accountability = new GatewayAccountabilityAdapter(
		gates.agent,
		await ledgerOptions(gates),
	);
	const call = describeGatewayCall(gates);
	const executionArgs = stripDestructiveApprovalArgs(gates.tool, gates.args);
	const argsHash = await hashValue(call.args);
	const decision = await compliance.check(call);
	const common = {
		resource: call.resource,
		operation: call.operation,
		actor: call.actor,
		source: call.source,
		decision,
		argsHash,
	};
	if (decision.verdict !== "allow") {
		await accountability.append({
			...common,
			outcome: decision.verdict === "deny" ? "denied" : "needs_approval",
		});
		await compliance.record(call, decision, {
			status: "not_applied",
			error: decision.reason,
		});
		return {
			failure: compliance.failure ?? refusalResult(decision),
			decision,
			executionArgs,
			settle: async () => null,
		};
	}
	let settled = false;
	return {
		failure: null,
		decision,
		executionArgs,
		verifiedHomeAgentPrincipalId: compliance.verifiedHomeAgentPrincipalId,
		verifiedOwnerToolUserId: compliance.verifiedOwnerToolUserId,
		settle: async (outcome) => {
			if (settled) return null;
			settled = true;
			const approval = compliance.approvalEvidence;
			const record = await accountability.append({
				...common,
				...(approval ? { approval } : {}),
				outcome: outcome.status,
			});
			await compliance.record(call, decision, outcome);
			return record;
		},
	};
}

function resultText(result: CallToolResult): string {
	return result.content
		.map((c) => (c.type === "text" ? c.text : ""))
		.join("\n")
		.slice(0, 1024);
}

function refusalResult(decision: ComplianceDecision): CallToolResult {
	return {
		isError: true,
		content: [
			{
				type: "text",
				text: `Call refused by ${decision.gate}: ${decision.reason}`,
			},
		],
	};
}

export type { CallOutcome };
