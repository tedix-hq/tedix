import { personalAgentAuditMetadata } from "@tedix/api-contract/utils/personal-agent-attribution";
import { resolveToolTrustLabel } from "@tedix/mcp-shared/content-sanitize";
import { catalogProjectionSource } from "./catalog-projection";
import { connectPlatformMounts } from "./codemode-connect-platform";
import { isDiscoveryShardTool } from "../aggregate-discovery-shards";
import { withFieldSelectionSchema } from "@tedix/api-contract/utils/tool-field-selection-schema";
import { gateDecisionMetadata } from "./gate-decision";
import { resolveHumanPolicyReplay } from "./tenant-human-replay";
import {
	resolveNativePolicyCandidate,
	tenantMachinePolicyFallbackBlocked,
} from "./tenant-native-candidate";
import {
	resolveTenantProfileCandidate,
	tenantProfileCandidateIsBounded,
} from "./tenant-profile-candidate";
import type { OwnerHostSession } from "./owner-host-session";
import {
	type CatalogToolAnnotations,
	codeModeCollisionOwners,
	projectedToolIdentity,
	CODEMODE_NAMESPACE,
	CODEMODE_CATALOG_TOOLS,
} from "./codemode-catalog-entries";
import {
	CodeModeAuthorizationError,
	assertCodeModeInnerToolAuthorized,
	evaluateMcpToolScopeAuthorization,
} from "./codemode-auth";
import { type CallToolResult } from "@modelcontextprotocol/server";
import {
	IdenticalFailureBudget,
	buildIdenticalCallKey,
} from "@tedix/tedi-codemode-core/failure-budget";
import {
	type CompletionEvidence,
	withCompletionEvidence,
	buildCompletionEvidence,
} from "@tedix/api-contract/schemas/execution-evidence";
import {
	type ActionReceipt,
	ACTION_RECEIPT_META_KEY,
} from "@tedix/api-contract/utils/action-receipt";
import {
	type OwnedReadObservation,
	type OwnedConnectedCollectionRead,
} from "@tedix/mcp-shared/read-observation-receipt";
import { recordFrom } from "./codemode-ui";
import { type ServerContext, type AppTool } from "./server-context";
import { codeModeAnalyticsSessionId } from "./caller-identity";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import {
	type McpCodeModeAnalyticsDataPointEvent,
	buildMcpCodeModeAnalyticsDataPoint,
} from "@tedix/api-contract/schemas/mcp-analytics";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	type McpEvent,
	getJsonSize,
	truncateErrorMessage,
	buildCallerAuditMetadata,
	trackMcpEvent,
	emitMcpAuditEvent,
} from "./utils/analytics";
import { toolRiskAuditMetadata } from "./tool-risk-policy";
import { admitGatewayCall, recordGatewayRefusal } from "./gateway-adapters";
import { resolveWireAnnotations } from "./tool-registration-policy";
import { type NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import { hasNoFundsRestriction, isNoFundsToolDenied } from "./no-funds-policy";
import {
	CONNECT_PAYMENT_DENIED,
	isNonPayingConnection,
	hasPaymentProof,
} from "./connect-payment-policy";
import {
	parseAdapterScope,
	type ResultStrategy,
} from "@tedix/api-contract/schemas/tools";
import {
	callToolResultText,
	isApprovedReplayCall,
	withDestructiveApprovalSchema,
} from "./governance";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { hashArguments } from "@tedix/agent-governance/hash";
import { INPUT_REQUIRED_META_KEY } from "./mrtr";
import { checkToolPayment, attachPaymentResponseMeta } from "./payments";
import { settleToolPayment } from "./payments-settlement";
import { executeTool, preflightSecretEgress } from "./tool-execution";
import type { ToolGatewayRouteState } from "./tool-gateway";
import { collectReturnedOpaqueValues } from "./utils/secret-egress-scan";
import {
	collectCodeModeCollectionRead,
	collectCodeModeReadObservation,
	attachCodeModeWidgetMetadata,
} from "./codemode-results";
import {
	CREDENTIAL_MISSING_META_KEY,
	unwrapCallToolResult,
} from "@tedix/mcp-shared/tool-result";
import {
	type JsonSchemaToolDescriptors,
	type ToolProvider,
	type ResolvedProvider,
} from "@cloudflare/codemode";

function isSideEffectfulTool(
	annotations: CatalogToolAnnotations | null,
): boolean {
	return annotations?.readOnlyHint !== true;
}

function innerToolError(result: CallToolResult): Error {
	const detail = recordFrom(result._meta?.["tedix/error"]);
	return Object.assign(new Error(callToolResultText(result)), {
		...(typeof detail?.code === "string" ? { code: detail.code } : {}),
		...(typeof detail?.status === "number" ? { status: detail.status } : {}),
		...(detail?.retryable === false ? { retryable: false } : {}),
		...(result._meta?.[CREDENTIAL_MISSING_META_KEY] === true
			? { credentialMissing: true }
			: {}),
	});
}

export function runSerializedSideEffect<T>(
	executionRefs: CodeModeExecutionRefs,
	fn: () => Promise<T>,
): Promise<T> {
	const run = executionRefs.sideEffectQueue.catch(() => undefined).then(fn);
	executionRefs.sideEffectQueue = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

const CODEMODE_PROVIDER_TYPES = [
	"declare namespace codemode {",
	"  /** Inspect this Code Mode execution context for live proof, audit correlation, and current gateway/tool counts. */",
	'  function __runtime(): Promise<{ mode: "stateless"; surface: "mcp-gateway"; executionId: string | null; appId: string; appSlug: string; organizationId: string | null; defaultOrganization?: { id: string; slug: string }; traceId: string; actor: { authType: string; userId: string | null; tediId: string | null; clientId: string | null; externalAgentPrincipalId: string | null; externalAgentSessionId: string | null; externalAgentHarness: string | null; externalAgentModel: string | null }; toolCount: number; namespaceCount: number; modules: string[]; executionSurface: { kind: "mcp-gateway"; surfaceId: string; sessionIds: string[]; participantIds: string[] } }>; ',
	"}",
].join("\n");

/**
 * Cumulative inner-call argument+result chars one Code Mode execution may
 * move before the gateway refuses further calls. Sized well above a dozen
 * page-sized CMS edits (~15 page payloads) while still bounding programs
 * whose per-call serialization would exceed the Worker's resource limits.
 */
export const CODEMODE_INNER_PAYLOAD_BUDGET_CHARS = 32 * 1024 * 1024;

/** Thrown when an inner call would cross {@link CODEMODE_INNER_PAYLOAD_BUDGET_CHARS}. */
export class CodeModePayloadBudgetError extends Error {}

export interface CodeModeExecutionRefs {
	authorizationDenial: CodeModeAuthorizationError | undefined;
	secretEgressError?: {
		message: string;
		code?: string;
		status?: number;
		retryable?: boolean;
	};
	approvalResult: CallToolResult | undefined;
	approvalExtra: { _meta?: Record<string, unknown> } | undefined;
	approvalSource: string | undefined;
	replayUnsafeBuiltinCalls: number;
	executionId: string | undefined;
	paymentExtra: { _meta?: Record<string, unknown> } | undefined;
	paymentResponses: Record<string, unknown>[];
	rpcCallCount: number;
	/**
	 * Serialized chars of inner-call arguments and results this execution has
	 * moved so far. Each inner result is serialized several times on the way
	 * back to the sandbox (evidence walks, analytics sizing, the transport
	 * copy), so a program of page-sized calls can exhaust the Worker's CPU or
	 * memory and die as a bare 1102 with no result and no receipts. The budget
	 * stops the run with a clear error while receipts still report which calls
	 * already committed.
	 */
	innerPayloadChars: number;
	/** The payload-budget refusal is recorded once per execution. */
	payloadBudgetRefusalRecorded: boolean;
	/** Inner calls that stopped because no credential was on file. */
	credentialMissingCalls: number;
	rpcNamespaces: Set<string>;
	/**
	 * Opaque strings (product refs, cursors, IDs) each tool namespace returned in
	 * this execution; the same namespace may be handed them back past the
	 * secret-egress opaque-token check.
	 */
	returnedOpaqueByNamespace: Map<string, Set<string>>;
	sideEffectQueue: Promise<void>;
	failureBudget: IdenticalFailureBudget;
	/** Discovery-option telemetry: how the model actually discovers. */
	discoverCalls: number;
	discoverParameterRequests: number;
	/** Serialized chars of discover.* results this execution received. */
	discoverResultChars: number;
	/** Dynamic Worker loads this execution started; 0 = worker-free path. */
	workerLoads: number;
	trust: { untrusted: Set<string>; trusted: Set<string> };
	/**
	 * EXECUTION RECEIPTS the executor observed itself, one per namespaced tool
	 * call this program made. Every inner call is already wrapped with
	 * `completionEvidence`, but a program returns a hand-built PROJECTION and
	 * routinely drops it — so the receipt has to travel out-of-band, beside the
	 * program's return value, or the delegation proof gate reads execution
	 * evidence as unknown for work that demonstrably ran.
	 */
	toolReceipts: {
		operation: string;
		status: CompletionEvidence["status"];
		error?: string;
		actionReceipt?: ActionReceipt;
	}[];
	/** Exact inner workflow run identities, retained even if JS returns a summary. */
	skillWorkflowRunIds: Set<string>;
	readObservations: OwnedReadObservation[];
	collectionReads: OwnedConnectedCollectionRead[];
	/** Verified owner-host Agent-Session for the current execution only. */
	ownerHostSession: OwnerHostSession | undefined;
}

function skillWorkflowRunId(value: unknown): string | null {
	const result = recordFrom(value);
	if (!result) return null;
	const candidates = [
		result.runId,
		recordFrom(result.data)?.runId,
		recordFrom(result.structuredContent)?.runId,
	];
	const runId = candidates.find(
		(candidate) =>
			typeof candidate === "string" &&
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
				candidate,
			),
	);
	return typeof runId === "string" ? runId : null;
}

export function callerOrganizationMetadata(
	serverCtx: ServerContext,
): Record<string, string> {
	const callerOrganizationId = serverCtx.callerIdentity?.organizationId;
	if (
		!callerOrganizationId ||
		callerOrganizationId === serverCtx.app.organizationId
	) {
		return {};
	}
	return { callerOrganizationId };
}

export function codeModeTailContext(
	serverCtx: ServerContext,
	executionId: string | undefined,
): Record<string, string> {
	return {
		appId: serverCtx.appId,
		appSlug: serverCtx.appSlug,
		orgId: serverCtx.app.organizationId ?? "",
		userId: serverCtx.callerIdentity?.userId ?? "",
		tediId: serverCtx.callerIdentity?.tediId ?? "",
		authType: serverCtx.callerIdentity?.authType ?? "anonymous",
		executionId: executionId ?? "",
		traceId: serverCtx.traceId,
	};
}

/**
 * Chars a direct MCP client's model would have read for this inner result:
 * its text parts, or the structured content when there is no text.
 */
function callToolResultChars(result: {
	content?: Array<{ type: string; text?: string }>;
	structuredContent?: unknown;
}): number {
	let chars = 0;
	for (const part of result.content ?? [])
		if (part.type === "text") chars += part.text?.length ?? 0;
	if (chars === 0 && result.structuredContent !== undefined)
		chars = JSON.stringify(result.structuredContent)?.length ?? 0;
	return chars;
}

export const writeCodeModeLog = createTelemetryWriter("mcp.codemode.log");

const schemaSizes = new WeakMap<AppTool, number>();

/** Count source contracts without projecting discovery entries or loading schemas. */
export function codeModeCatalogSize(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	collisionKeys: ReadonlySet<string>,
): {
	catalogChars: number;
	catalogToolCount: number;
	catalogComplete: boolean;
} {
	let catalogChars = 0;
	let catalogToolCount = 0;
	let catalogComplete = serverCtx.codeModeCatalogComplete === true;
	for (const [toolId, tool] of serverCtx.loadedTools) {
		const { namespace, ownerKey } = projectedToolIdentity(
			toolId,
			tool,
			namespaceOverrides,
		);
		if (collisionKeys.has(ownerKey)) continue;
		try {
			if (
				!evaluateMcpToolScopeAuthorization(serverCtx, tool, namespace)
					.authorized
			)
				continue;
		} catch (error) {
			// Discovery and dispatch deny missing mappings. These rows cannot
			// contribute to the caller's reachable catalog, just like missing scopes.
			if (
				!(error instanceof Error) ||
				!error.message.startsWith("Missing MCP capability mapping for tool:")
			)
				catalogComplete = false;
			continue;
		}
		const source = catalogProjectionSource(tool) ?? tool;
		let chars = tool.inputSchemaChars ?? schemaSizes.get(source);
		if (chars === undefined) {
			if (isDiscoveryShardTool(tool.config)) {
				catalogComplete = false;
				continue;
			}
			chars = JSON.stringify(tool.inputSchema).length;
			schemaSizes.set(source, chars);
		}
		catalogChars += toolId.length + (tool.description?.length ?? 0) + chars;
		catalogToolCount++;
	}
	return { catalogChars, catalogToolCount, catalogComplete };
}

const writeCodeModeTelemetry = createTelemetryWriter("mcp.codemode.analytics");

export function writeCodeModeAnalytics(
	serverCtx: ServerContext,
	event: McpCodeModeAnalyticsDataPointEvent,
): void {
	const dataset = serverCtx.env.CODEMODE_ANALYTICS;
	if (!dataset) return;
	writeCodeModeTelemetry(
		() =>
			dataset.writeDataPoint(
				buildMcpCodeModeAnalyticsDataPoint({
					...event,
					clientComponent: serverCtx.callerIdentity?.clientComponent,
					cliVersion: serverCtx.callerIdentity?.cliVersion,
				}),
			),
		serverCtx.ctx.waitUntil.bind(serverCtx.ctx),
	);
}

function splitToolArgs(args: Record<string, unknown>): {
	toolArgs: Record<string, unknown>;
	inlineExtra: { _meta?: Record<string, unknown> } | undefined;
} {
	const { _meta, ...toolArgs } = args;
	return {
		toolArgs,
		inlineExtra: isRecord(_meta) ? { _meta } : undefined,
	};
}

function emitCodeModeAuthorizationDenied(
	serverCtx: ServerContext,
	tool: AppTool,
	namespace: string,
	args: Record<string, unknown>,
	error: CodeModeAuthorizationError,
	executionId: string | undefined,
): void {
	if (!executionId) return;

	const event: McpEvent = {
		timestamp: new Date().toISOString(),
		eventType: "tool_call",
		appId: serverCtx.appId,
		appSlug: serverCtx.appSlug,
		organizationId: serverCtx.app?.organizationId,
		toolName: tool.toolId,
		toolInputSize: getJsonSize(args),
		userId: serverCtx.callerIdentity?.userId,
		tediId: serverCtx.callerIdentity?.tediId,
		clientId: serverCtx.callerIdentity?.clientId,
		authType: serverCtx.callerIdentity?.authType,
		traceId: serverCtx.traceId,
		executionId,
		success: false,
		durationMs: 0,
		errorCode: error.name,
		errorMessage: truncateErrorMessage(error.message),
		metadata: {
			...buildCallerAuditMetadata(serverCtx.callerIdentity),
			...(serverCtx.personalAgentSession
				? personalAgentAuditMetadata(serverCtx.personalAgentSession)
				: {}),
			...toolRiskAuditMetadata(tool),
			...gateDecisionMetadata("tool_scope", "deny", "insufficient_scope"),
			namespace,
			requiredScopes: error.requiredScopes.join(","),
			missingScopes: error.missingScopes.join(","),
		},
	};

	trackMcpEvent(serverCtx.env, event);
	emitMcpAuditEvent(
		serverCtx.env,
		event,
		serverCtx.ctx.waitUntil.bind(serverCtx.ctx),
	);
}

/** Enumerating names must not allocate executable closures for the full catalog. */
function lazyRecord<T>(
	names: string[],
	read: (name: string) => T,
): Record<string, T> {
	const known = new Set(names);
	return new Proxy(Object.create(null) as Record<string, T>, {
		ownKeys: () => names,
		getOwnPropertyDescriptor: (_, name) =>
			typeof name === "string" && known.has(name)
				? { configurable: true, enumerable: true }
				: undefined,
		get: (_, name) =>
			typeof name === "string" && known.has(name) ? read(name) : undefined,
	});
}

export function buildConnectPlatformGroup(
	server: ServerContext,
	groups: ReadonlyMap<string, NamespaceGroup>,
): NamespaceGroup | undefined {
	const mounts = connectPlatformMounts(server);
	if (!mounts) return undefined;
	const names = new Set(
		[...mounts.byNamespace.keys()].flatMap((namespace) =>
			Object.keys(groups.get(namespace)?.fns ?? {}),
		),
	);
	if (names.size === 0) return undefined;
	return {
		schemas: {},
		fns: lazyRecord([...names], (name) => async (input) => {
			const wrapped = recordFrom(input);
			const target = mounts.resolve(wrapped?.organization);
			const args = wrapped?.args === undefined ? {} : recordFrom(wrapped.args);
			if (
				!args ||
				Object.keys(wrapped ?? {}).some(
					(key) => key !== "organization" && key !== "args",
				)
			) {
				throw new Error("Pass platform tool arguments inside args.");
			}
			const binding = groups.get(target.namespace)?.fns[name];
			if (!binding)
				throw new Error("Tool is unavailable in the selected organization.");
			return binding(args);
		}),
	};
}

export function buildLazyNamespaceGroups(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	executionRefs: CodeModeExecutionRefs,
	collisionKeys: ReadonlySet<string>,
): Map<string, NamespaceGroup> {
	const names = new Map<string, Map<string, string>>();
	for (const [toolId, tool] of serverCtx.loadedTools) {
		const { namespace, safeName, ownerKey } = projectedToolIdentity(
			toolId,
			tool,
			namespaceOverrides,
		);
		if (collisionKeys.has(ownerKey)) continue;
		if (!names.has(namespace)) names.set(namespace, new Map());
		names.get(namespace)!.set(safeName, toolId);
	}
	return new Map(
		[...names].map(([namespace, tools]) => {
			const bindings = new Map<string, NamespaceGroup>();
			let schemaGroup: NamespaceGroup | undefined;
			const load = (name: string) => {
				let group = bindings.get(name);
				if (!group) {
					const toolId = tools.get(name)!;
					group = buildNamespaceGroups(
						serverCtx,
						namespaceOverrides,
						executionRefs,
						collisionKeys,
						undefined,
						new Map([[toolId, serverCtx.loadedTools.get(toolId)!]]),
					).get(namespace)!;
					bindings.set(name, group);
				}
				return group;
			};
			const toolNames = [...tools.keys()];
			return [
				namespace,
				{
					fns: lazyRecord(toolNames, (name) => load(name).fns[name]!),
					get schemas() {
						schemaGroup ??= buildNamespaceGroups(
							serverCtx,
							namespaceOverrides,
							executionRefs,
							collisionKeys,
							new Set([namespace]),
						).get(namespace)!;
						return schemaGroup.schemas;
					},
				},
			];
		}),
	);
}

export function buildNamespaceGroups(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	executionRefs: CodeModeExecutionRefs,
	collisionKeys: ReadonlySet<string> = new Set(
		codeModeCollisionOwners(serverCtx, namespaceOverrides).keys(),
	),
	namespaceFilter?: ReadonlySet<string>,
	selectedTools: ReadonlyMap<string, AppTool> = serverCtx.loadedTools,
): Map<string, NamespaceGroup> {
	const groups = new Map<string, NamespaceGroup>();
	const toolOwners = new Map<string, string>();

	// Connection-level denial is constant for the whole pass; only the
	// per-tool financial check varies.
	const connectionRestricted = hasNoFundsRestriction(serverCtx);

	for (const [toolId, tool] of selectedTools) {
		const {
			namespace: ns,
			safeName,
			ownerKey,
		} = projectedToolIdentity(toolId, tool, namespaceOverrides);
		if (namespaceFilter && !namespaceFilter.has(ns)) continue;
		if (collisionKeys.has(ownerKey)) continue;
		toolOwners.set(ownerKey, toolId);

		if (!groups.has(ns)) {
			groups.set(ns, { fns: {}, schemas: {} });
		}
		const group = groups.get(ns)!;
		const refuse = (
			args: Record<string, unknown>,
			gate: Parameters<typeof recordGatewayRefusal>[1],
			reason: string,
		) =>
			recordGatewayRefusal(
				{
					agent: serverCtx,
					tool,
					args,
					annotations: resolveWireAnnotations(tool),
					toolName: `${ns}.${safeName}`,
					surface: "mcp_codemode",
				},
				gate,
				reason,
			);
		if (connectionRestricted && isNoFundsToolDenied(tool)) {
			group.fns[safeName] = async (args) => {
				await refuse(args, "tool_scope", "payment_denied");
				throw new Error(CONNECT_PAYMENT_DENIED);
			};
			continue;
		}

		// Executable function — routes through the full ToolHandler pipeline
		group.fns[safeName] = async (args: Record<string, unknown>) => {
			// Resolve before authorization, approvals and egress checks so all
			// decisions use the current definition, never the index placeholder.
			if (isDiscoveryShardTool(tool.config)) {
				if (!serverCtx.loadDiscoveryTool)
					throw new Error("Discovery schema loader is unavailable");
				const full = await serverCtx.loadDiscoveryTool(tool);
				const scoped = { ...serverCtx, loadedTools: new Map([[toolId, full]]) };
				const binding = buildNamespaceGroups(
					scoped,
					namespaceOverrides,
					executionRefs,
					collisionKeys,
				).get(ns)?.fns[safeName];
				if (!binding) throw new Error("Discovery tool is no longer callable");
				return binding(args);
			}
			const retryKey = buildIdenticalCallKey(ownerKey, args);
			const retryState = executionRefs.failureBudget.state(retryKey);
			if (retryState.blocked) {
				await refuse(args, "budget", "identical_call_blocked");
				throw new Error(
					"Identical call blocked after repeated failures. Change the arguments or execution plan.",
				);
			}
			let actionReceipt: ActionReceipt | undefined;
			let admitted = false;
			const runTool = async () => {
				if (executionRefs.approvalResult)
					throw new Error("Destructive approval pending");
				const { toolArgs, inlineExtra } = splitToolArgs(args);
				const callPayloadChars = getJsonSize(toolArgs);
				if (
					executionRefs.innerPayloadChars + callPayloadChars >
					CODEMODE_INNER_PAYLOAD_BUDGET_CHARS
				) {
					if (!executionRefs.payloadBudgetRefusalRecorded) {
						executionRefs.payloadBudgetRefusalRecorded = true;
						await refuse(args, "budget", "payload_budget_exceeded");
					}
					throw new CodeModePayloadBudgetError(
						`Code Mode execution budget exceeded: inner calls already moved ${executionRefs.innerPayloadChars} chars of arguments and results (limit ${CODEMODE_INNER_PAYLOAD_BUDGET_CHARS}); this call needs about ${callPayloadChars} more. Narrow the projections or split the program; calls that already ran are listed in toolReceipts.`,
					);
				}
				executionRefs.innerPayloadChars += callPayloadChars;
				const secretEgress = await preflightSecretEgress(
					serverCtx,
					tool,
					toolArgs,
					executionRefs.returnedOpaqueByNamespace.get(ns),
				);
				if (secretEgress.denial) throw innerToolError(secretEgress.denial);
				if (
					isNonPayingConnection(
						serverCtx.connectionAppSlug ?? serverCtx.appSlug,
					) &&
					hasPaymentProof(undefined, inlineExtra?._meta)
				) {
					throw new Error(CONNECT_PAYMENT_DENIED);
				}
				const candidate =
					(await resolveTenantProfileCandidate(serverCtx, tool, toolArgs)) ??
					(await resolveHumanPolicyReplay(
						serverCtx,
						tool,
						toolArgs,
						inlineExtra?._meta?.["com.tedix/approvalRequestId"] ??
							executionRefs.approvalExtra?._meta?.[
								"com.tedix/approvalRequestId"
							],
					).catch(() => null));
				const nativeCandidate = await resolveNativePolicyCandidate(
					serverCtx,
					tool,
					toolArgs,
				).catch(() => null);
				if (
					!candidate &&
					!nativeCandidate &&
					(await tenantMachinePolicyFallbackBlocked(serverCtx, tool))
				)
					throw new Error(
						"The organization's tool policy could not be verified; no action was executed.",
					);
				if (candidate?.effect.disposition === "deny")
					throw new Error("The organization's tool policy denies this action.");
				const bounded =
					!!candidate && tenantProfileCandidateIsBounded(candidate, tool);
				const effectiveCandidate =
					candidate && !bounded && candidate.effect.disposition === "allow"
						? {
								...candidate,
								effect: { ...candidate.effect, disposition: "ask" as const },
							}
						: candidate;
				try {
					assertCodeModeInnerToolAuthorized(
						serverCtx,
						tool,
						ns,
						toolArgs,
						bounded,
					);
				} catch (error) {
					if (error instanceof CodeModeAuthorizationError) {
						executionRefs.authorizationDenial ??= error;
						emitCodeModeAuthorizationDenied(
							serverCtx,
							tool,
							ns,
							args ?? {},
							error,
							executionRefs.executionId,
						);
					}
					throw error;
				}
				// The declared capability folded in, exactly as `buildCatalogProvider`
				// does for discovery. Passing raw `tool.annotations` here meant
				// discovery and ENFORCEMENT disagreed inside this one file: a row
				// declared `destructive` with no upstream annotations was advertised
				// by `discover.search()` as `destructiveHint: true` and then executed
				// with no approval and no elicitation, because
				// `requireDestructiveToolApproval` keys on
				// `annotations?.destructiveHint !== true`.
				//
				// That row shape is the PRIMARY PRODUCT of declared capability —
				// `updateAppTool` sets `writeCapability` while leaving `annotations`
				// untouched, for the ~52 third-party tools whose upstream never sends
				// annotations at all. So the declaration was inert on the one path
				// tedis actually execute on, which is the gateway-native default.
				const declaredAnnotations = resolveWireAnnotations(tool);
				const approvalExtra = {
					_meta: {
						...executionRefs.approvalExtra?._meta,
						...(inlineExtra?._meta?.["com.tedix/approvalRequestId"]
							? {
									"com.tedix/approvalRequestId":
										inlineExtra._meta["com.tedix/approvalRequestId"],
								}
							: {}),
					},
				};
				const toolGateway: ToolGatewayRouteState = {};
				const admission = await admitGatewayCall({
					agent:
						executionRefs.ownerHostSession && serverCtx.callerIdentity
							? {
									...serverCtx,
									callerIdentity: {
										...serverCtx.callerIdentity,
										ownerHostSessionId:
											executionRefs.ownerHostSession.sessionId,
									},
								}
							: serverCtx,
					tool,
					annotations: declaredAnnotations,
					args: toolArgs,
					toolName: `${ns}.${safeName}`,
					surface: "mcp_codemode",
					toolGateway,
					approval: {
						toolName: `${ns}.${safeName}`,
						// Replaying a partially executed program could repeat writes.
						allowSyncMrtr:
							isModernMcpRequest(executionRefs.approvalExtra?._meta) &&
							executionRefs.rpcCallCount === 0 &&
							executionRefs.replayUnsafeBuiltinCalls === 0,
						autoConfirmAgent:
							serverCtx.callerIdentity?.authType === "tedi" ||
							serverCtx.callerIdentity?.authType === "service",
						args: toolArgs,
						tenantPolicyCandidate: effectiveCandidate ?? undefined,
						nativePolicyCandidate: nativeCandidate ?? undefined,
						extra: approvalExtra,
						requestBinding: executionRefs.approvalSource
							? await sha256Hex(
									JSON.stringify([executionRefs.approvalSource, toolArgs]),
								)
							: undefined,
						// Same function as the change record's argsHash.
						...(executionRefs.approvalSource
							? { requestBindingArgsHash: await hashArguments(toolArgs) }
							: {}),
					},
				});
				admitted = true;
				if (admission.failure) {
					if (admission.failure._meta?.[INPUT_REQUIRED_META_KEY]) {
						executionRefs.approvalResult = admission.failure;
					}
					throw new Error(callToolResultText(admission.failure));
				}
				const { executionArgs } = admission;

				const payment = await checkToolPayment({
					agent: serverCtx,
					tool,
					args: executionArgs,
					extra: executionRefs.paymentExtra ?? inlineExtra,
				}).catch(async (error: unknown) => {
					await admission.settle({
						status: "not_applied",
						error: "payment_check_failed",
					});
					throw error;
				});
				if (!payment.paid) {
					await admission.settle({
						status: "not_applied",
						error: "payment_required",
					});
					return payment.result;
				}

				const adapterScope = parseAdapterScope(tool.adapterScope);
				const resultStrategy = (tool.resultStrategy ??
					"text") as ResultStrategy;

				const rpcStart = Date.now();
				const innerCallOrdinal = executionRefs.rpcCallCount++;
				let rpcSuccess = true;
				let innerResultChars = 0;
				try {
					const result = await executeTool(serverCtx, tool, executionArgs, {
						adapterScope,
						resultStrategy,
						executionId: executionRefs.executionId,
						secretEgressDecision: secretEgress.decision,
						toolGateway,
						ownerHostSession: executionRefs.ownerHostSession,
						verifiedHomeAgentPrincipalId:
							admission.verifiedHomeAgentPrincipalId,
						verifiedOwnerToolUserId: admission.verifiedOwnerToolUserId,
						...(nativeCandidate
							? { expectedNativePolicyRevalidate: nativeCandidate.revalidate }
							: {}),
						...(candidate ? { expectedPolicyProbe: candidate.probe } : {}),
						homeApprovedCall: isApprovedReplayCall(serverCtx, {
							extra: approvalExtra,
						}),
					});
					innerResultChars = callToolResultChars(result);
					executionRefs.innerPayloadChars += innerResultChars;
					if (result.isError) {
						rpcSuccess = false;
						throw innerToolError(result);
					}
					collectCodeModeCollectionRead({
						meta: result._meta,
						executionId: executionRefs.executionId,
						innerCallOrdinal,
						into: executionRefs.collectionReads,
					});
					const settlement = await settleToolPayment(
						serverCtx,
						payment.settlement,
					);
					if (!settlement.settled) {
						rpcSuccess = false;
						throw new Error(callToolResultText(settlement.result));
					}
					const paymentResponse =
						settlement.paymentResponse ?? payment.paymentResponse;
					const paidResult = attachPaymentResponseMeta(result, paymentResponse);
					collectCodeModeReadObservation({
						meta: paidResult._meta,
						executionId: executionRefs.executionId,
						innerCallOrdinal,
						into: executionRefs.readObservations,
					});
					if (paymentResponse) {
						executionRefs.paymentResponses.push(paymentResponse);
					}
					if (paidResult.isError) {
						// An inner MCP failure must fail the Code Mode program. Merely
						// recording failed telemetry and then returning the text lets
						// `await namespace.tool()` resolve to an error-looking string;
						// the outer `code` tool and callers such as Home write settlement
						// then record a provider failure as successful execution.
						rpcSuccess = false;
						throw innerToolError(paidResult);
					}

					const normalizedResult = unwrapCallToolResult(
						paidResult,
						tool.toolId,
					);
					let returnedOpaque = executionRefs.returnedOpaqueByNamespace.get(ns);
					if (!returnedOpaque) {
						returnedOpaque = new Set();
						executionRefs.returnedOpaqueByNamespace.set(ns, returnedOpaque);
					}
					collectReturnedOpaqueValues(normalizedResult, returnedOpaque);
					if (declaredAnnotations?.readOnlyHint === false)
						actionReceipt = recordFrom(
							recordFrom(paidResult._meta)?.[ACTION_RECEIPT_META_KEY],
						) as unknown as ActionReceipt | undefined;
					const normalizedRecord = recordFrom(normalizedResult);
					if (normalizedRecord) {
						const {
							appCapabilities: _appCapabilities,
							layoutSpec,
							...data
						} = normalizedRecord;
						return attachCodeModeWidgetMetadata(
							actionReceipt
								? { ...data, actionReceipt }
								: Object.keys(data).length > 0
									? data
									: normalizedRecord,
							serverCtx,
							tool,
							recordFrom(layoutSpec) ?? undefined,
						);
					}
					return normalizedResult;
				} catch (err) {
					rpcSuccess = false;
					throw err;
				} finally {
					const durationMs = Date.now() - rpcStart;
					await admission.settle(
						rpcSuccess
							? { status: "applied", durationMs }
							: {
									status: "not_applied",
									error: "inner_tool_failed",
									durationMs,
								},
					);
					executionRefs.rpcNamespaces.add(ns);
					writeCodeModeLog(() =>
						console.log(
							JSON.stringify({
								_cm: "rpc",
								...codeModeTailContext(serverCtx, executionRefs.executionId),
								ns,
								tool: safeName,
								durationMs,
								innerResultChars,
								success: rpcSuccess,
							}),
						),
					);
					writeCodeModeAnalytics(serverCtx, {
						eventType: "rpc",
						appId: serverCtx.appId,
						appSlug: serverCtx.appSlug,
						organizationId: serverCtx.app.organizationId,
						toolName: `${ns}.${safeName}`,
						sessionId: codeModeAnalyticsSessionId(serverCtx.callerIdentity),
						userId: serverCtx.callerIdentity?.userId,
						tediId: serverCtx.callerIdentity?.tediId,
						authType: serverCtx.callerIdentity?.authType,
						executionId: executionRefs.executionId,
						traceId: serverCtx.traceId,
						durationMs,
						innerResultChars,
						success: rpcSuccess,
					});
				}
			};
			const runWithEvidence = async () => {
				try {
					const result = await runTool();
					const evidence = buildCompletionEvidence({
						operation: safeName,
						result,
						retryKey,
						attempts: retryState.attempts,
						limit: retryState.limit,
					});
					const updatedRetryState =
						evidence.status === "failed" || evidence.status === "partial"
							? executionRefs.failureBudget.recordFailure(retryKey)
							: executionRefs.failureBudget.recordSuccess(retryKey);
					const resultRecord = recordFrom(result);
					if (
						safeName === "run_skill_workflow" &&
						evidence.status === "succeeded"
					) {
						const runId = skillWorkflowRunId(result);
						if (runId && executionRefs.skillWorkflowRunIds.size < 40)
							executionRefs.skillWorkflowRunIds.add(runId);
					}
					const resultError =
						evidence.status === "failed" || evidence.status === "partial"
							? typeof resultRecord?.error === "string"
								? resultRecord.error
								: typeof resultRecord?.message === "string"
									? resultRecord.message
									: undefined
							: undefined;
					const { integrity } = resolveToolTrustLabel({
						transport: tool.config?.transport,
						sensitiveData: tool.sensitiveData,
					});
					executionRefs.trust[integrity].add(`${ns}.${safeName}`);
					executionRefs.toolReceipts.push({
						operation: `${ns}.${safeName}`,
						status: evidence.status,
						...(actionReceipt ? { actionReceipt } : {}),
						...(resultError ? { error: resultError.slice(0, 300) } : {}),
					});
					return withCompletionEvidence(safeName, result, {
						key: retryKey,
						attempts: updatedRetryState.attempts,
						limit: updatedRetryState.limit,
					});
				} catch (error) {
					if (!admitted && !(error instanceof CodeModePayloadBudgetError)) {
						// Stopped before the gates ran, so admission wrote no record.
						const secretEgressDenied =
							(error as { code?: unknown } | null)?.code ===
							"SECRET_EGRESS_DENIED";
						await refuse(
							args,
							secretEgressDenied ? "secret_egress" : "tool_scope",
							secretEgressDenied
								? "secret_egress_denied"
								: "pre_admission_refused",
						);
					}
					if (error instanceof Error) {
						const detail = error as Error & {
							code?: unknown;
							status?: unknown;
							retryable?: unknown;
						};
						if (detail.code === "SECRET_EGRESS_DENIED") {
							executionRefs.secretEgressError ??= {
								message: detail.message,
								...(typeof detail.code === "string"
									? { code: detail.code }
									: {}),
								...(typeof detail.status === "number"
									? { status: detail.status }
									: {}),
								...(typeof detail.retryable === "boolean"
									? { retryable: detail.retryable }
									: {}),
							};
						}
					}
					const retryable =
						!(error instanceof Error) ||
						(error as Error & { retryable?: boolean }).retryable !== false;
					if (
						(error as { credentialMissing?: unknown } | null)?.credentialMissing
					)
						executionRefs.credentialMissingCalls += 1;
					if (retryable) executionRefs.failureBudget.recordFailure(retryKey);
					else executionRefs.failureBudget.recordNonRetryableFailure(retryKey);
					executionRefs.toolReceipts.push({
						operation: `${ns}.${safeName}`,
						status: "failed",
						error: (error instanceof Error
							? error.message
							: String(error)
						).slice(0, 300),
					});
					throw error;
				}
			};
			return isModernMcpRequest(executionRefs.approvalExtra?._meta) ||
				isSideEffectfulTool(tool.annotations)
				? runSerializedSideEffect(executionRefs, runWithEvidence)
				: runWithEvidence();
		};

		// Large catalogs omit inline types, so avoid projecting unused schemas.
		Object.defineProperty(group.schemas, safeName, {
			enumerable: true,
			get: () => ({
				description: tool.description ?? toolId,
				inputSchema: {
					type: "object" as const,
					properties: (withFieldSelectionSchema(
						withDestructiveApprovalSchema(tool, resolveWireAnnotations(tool)),
					).properties ??
						{}) as JsonSchemaToolDescriptors[string]["inputSchema"]["properties"],
				},
			}),
		});
	}

	return groups;
}

export function buildRuntimeProvider(
	serverCtx: ServerContext,
	executionRefs: CodeModeExecutionRefs,
	getCounts: () => {
		modules: string[];
		namespaceCount: number;
		toolCount: number;
	},
): ToolProvider {
	return {
		name: CODEMODE_NAMESPACE,
		tools: {
			__runtime: {
				description: CODEMODE_CATALOG_TOOLS.__runtime.description,
				execute: async () => {
					const executionId = executionRefs.executionId ?? null;
					const counts = getCounts();
					const defaultOrg =
						serverCtx.callerIdentity?.connectDefaultOrganization;
					const userId = serverCtx.callerIdentity?.userId ?? null;
					const tediId = serverCtx.callerIdentity?.tediId ?? null;
					const externalAgentPrincipalId =
						serverCtx.callerIdentity?.externalAgentPrincipalId ?? null;
					const externalAgentSessionId =
						serverCtx.callerIdentity?.externalAgentSessionId ?? null;
					const participantIds = [
						tediId,
						externalAgentPrincipalId,
						userId,
					].filter(
						(value): value is string =>
							typeof value === "string" && value.length > 0,
					);
					return {
						mode: "stateless" as const,
						surface: "mcp-gateway" as const,
						executionId,
						appId: serverCtx.appId,
						appSlug: serverCtx.appSlug,
						organizationId: serverCtx.app.organizationId ?? null,
						...(defaultOrg
							? {
									defaultOrganization: {
										id: defaultOrg.organizationId,
										slug: defaultOrg.gatewaySlug.replace(/-unified$/, ""),
									},
								}
							: {}),
						traceId: serverCtx.traceId,
						actor: {
							authType: serverCtx.callerIdentity?.authType ?? "anonymous",
							userId,
							tediId,
							clientId: serverCtx.callerIdentity?.clientId ?? null,
							externalAgentPrincipalId,
							externalAgentSessionId,
							externalAgentHarness:
								serverCtx.callerIdentity?.externalAgentHarness ?? null,
							externalAgentModel:
								serverCtx.callerIdentity?.externalAgentModel ?? null,
						},
						toolCount: counts.toolCount,
						namespaceCount: counts.namespaceCount,
						modules: counts.modules,
						executionSurface: {
							kind: "mcp-gateway" as const,
							surfaceId: `mcp-gateway:${serverCtx.appId}`,
							sessionIds: [externalAgentSessionId, executionId].filter(
								(value): value is string => Boolean(value),
							),
							participantIds,
						},
					};
				},
			},
		},
		types: CODEMODE_PROVIDER_TYPES,
	};
}

// =============================================================================
// PROVIDER RESOLUTION
// =============================================================================

/**
 * Execution-only aliases for tools that moved out of a flat namespace.
 *
 * Connect once served every app of an organization as `<org>_unified.<tool>`;
 * each app now has its own namespace. Code written against the flat name keeps
 * working when exactly one moved tool answers to it and the flat namespace has
 * no tool of its own by that name. Aliases are callable but never enumerated,
 * so discovery only teaches the current names.
 */
export function legacyNamespaceAliases(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	namespaceGroups: Map<string, NamespaceGroup>,
	collisionKeys: ReadonlySet<string>,
): Map<string, Record<string, NamespaceGroup["fns"][string]>> {
	const candidates = new Map<
		string,
		Map<string, Array<{ namespace: string; name: string }>>
	>();
	for (const [toolId, tool] of serverCtx.loadedTools) {
		const legacy = tool.config?._aggregateLegacyNamespace;
		if (typeof legacy !== "string") continue;
		const { namespace, safeName, ownerKey } = projectedToolIdentity(
			toolId,
			tool,
			namespaceOverrides,
		);
		const legacyNamespace = legacy.replace(/[^a-zA-Z0-9_]/g, "_");
		const fns = namespaceGroups.get(namespace)?.fns;
		if (
			!fns ||
			!Object.hasOwn(fns, safeName) ||
			collisionKeys.has(ownerKey) ||
			legacyNamespace === namespace
		)
			continue;
		const names = candidates.get(legacyNamespace) ?? new Map();
		names.set(safeName, [
			...(names.get(safeName) ?? []),
			{ namespace, name: safeName },
		]);
		candidates.set(legacyNamespace, names);
	}
	const aliases = new Map<
		string,
		Record<string, NamespaceGroup["fns"][string]>
	>();
	for (const [legacyNamespace, names] of candidates) {
		const own = namespaceGroups.get(legacyNamespace)?.fns ?? {};
		const available = [...names].filter(
			([name, owners]) => owners.length === 1 && !Object.hasOwn(own, name),
		);
		if (available.length > 0)
			aliases.set(
				legacyNamespace,
				lazyRecord(
					available.map(([name]) => name),
					(name) => {
						const owner = names.get(name)![0]!;
						return namespaceGroups.get(owner.namespace)!.fns[owner.name]!;
					},
				),
			);
	}
	return aliases;
}

export function withLegacyNamespaceAliases(
	providers: ResolvedProvider[],
	aliases: Map<string, Record<string, NamespaceGroup["fns"][string]>>,
): ResolvedProvider[] {
	const merged = providers.map((provider) => {
		const extra = aliases.get(provider.name);
		return extra
			? {
					...provider,
					fns: lazyRecord(
						[...new Set([...Object.keys(extra), ...Object.keys(provider.fns)])],
						(name) =>
							Object.hasOwn(provider.fns, name)
								? provider.fns[name]!
								: (extra[name] as ResolvedProvider["fns"][string]),
					),
				}
			: provider;
	});
	for (const [name, fns] of aliases) {
		if (!providers.some((provider) => provider.name === name)) {
			merged.push({ name, fns: fns as ResolvedProvider["fns"] });
		}
	}
	return merged.map((provider) => ({
		...provider,
		// Enumerating a namespace must not construct its executable handlers.
		fns: lazyRecord(
			Object.keys(provider.fns),
			(name) =>
				(...args: unknown[]) =>
					provider.fns[name]!(...args),
		),
	}));
}

// The SDK dispatcher preserves only Error.message. Encode structured errors
// on that channel and reconstruct an Error inside the sandbox, after RPC.
const INNER_ERROR_PREFIX = "tedix:inner-tool-error:";
export function withInnerErrorTransport(
	provider: ResolvedProvider,
): ResolvedProvider {
	const names = Object.keys(provider.fns);
	return {
		...provider,
		fns: lazyRecord(names, (name) => async (...args: unknown[]) => {
			try {
				return await provider.fns[name]!(...args);
			} catch (error) {
				const detail = error as { code?: unknown; status?: unknown } | null;
				if (
					error instanceof Error &&
					(typeof detail?.code === "string" ||
						typeof detail?.status === "number")
				) {
					throw new Error(
						INNER_ERROR_PREFIX +
							JSON.stringify({
								message: error.message,
								code: detail.code,
								status: detail.status,
							}),
					);
				}
				throw error;
			}
		}),
		get prelude() {
			return [
				provider.prelude,
				// Decode once per namespace at the RPC boundary. Touching every SDK
				// proxy property here pins two closures per tool, including aliases.
				`
    {
      const dispatcher = __dispatchers.${provider.name};
      __dispatchers.${provider.name} = { async call(...args) {
        const response = await dispatcher.call(...args);
        if (response.startsWith('{"error":')) {
          const data = JSON.parse(response);
          if (typeof data.error === "string" && data.error.startsWith(${JSON.stringify(INNER_ERROR_PREFIX)})) {
            const detail = JSON.parse(data.error.slice(${INNER_ERROR_PREFIX.length}));
            throw Object.assign(new Error(detail.message), { code: detail.code, status: detail.status });
          }
        }
        return response;
      } };
    }`,
			]
				.filter(Boolean)
				.join("\n");
		},
	};
}

/**
 * Sandbox code that exposes every provider namespace on `globalThis`. Each
 * property is a getter that returns the namespace binding on first access, so
 * `globalThis[ns]` and `const api = globalThis["ns"]` reach the same proxy as a
 * literal `ns.tool()` call. Names are identifiers the executor has validated.
 */
export function namespaceGlobalsPrelude(names: readonly string[]): string {
	const identifiers = [...new Set(names)].filter((name) =>
		/^[A-Za-z_$][\w$]*$/.test(name),
	);
	if (identifiers.length === 0) return "";
	const getters = identifiers
		.map((name) => `[${JSON.stringify(name)}, () => ${name}]`)
		.join(", ");
	return `    for (const [__tedixName, __tedixGet] of [${getters}]) {
      try {
        Object.defineProperty(globalThis, __tedixName, { configurable: true, enumerable: false, get: __tedixGet });
      } catch {}
    }`;
}

/**
 * Convert namespace groups into resolved providers for the executor.
 */
export function buildProviders(
	namespaceGroups: Map<string, NamespaceGroup>,
): ResolvedProvider[] {
	const providers: ResolvedProvider[] = [];

	for (const [ns, group] of namespaceGroups) {
		providers.push({
			name: ns,
			fns: group.fns as Record<
				string,
				(...args: unknown[]) => Promise<unknown>
			>,
		});
	}

	return providers;
}
