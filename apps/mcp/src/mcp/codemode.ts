import { personalAgentAuditMetadata } from "@tedix/api-contract/utils/personal-agent-attribution";
/**
 * Code Mode for Tedix MCP
 *
 * Collapses all app tools into a single `code` tool using
 * @cloudflare/codemode ToolProvider namespaces.
 *
 * Namespaces are auto-derived from endpoint prefixes and can be
 * overridden per-app via mcpConfig.codeModeNamespaces in D1.
 * Works for any MCP app on the platform — fully config-driven.
 *
 * Registration lives here; provider execution, catalog discovery, flows and
 * result shaping live in the sibling codemode-*.ts modules.
 *
 * @see docs/engineering/mcp/codemode.md
 * @module @tedix/mcp/mcp/codemode
 */
import {
	type McpServer,
	type ServerContext as McpCtx,
} from "@modelcontextprotocol/server";
import { executeMeteredCodeMode } from "./code-run-admission";
import { type ServerContext } from "./server-context";
import { codeModeAnalyticsSessionId } from "./caller-identity";
import {
	isCodeModeAvailable,
	CODE_MODE_TOOL_ANNOTATIONS,
} from "@tedix/mcp-shared/codemode";
import {
	type CodeModeExecutionRefs,
	runSerializedSideEffect,
	buildRuntimeProvider,
	withInnerErrorTransport,
	buildProviders,
	namespaceGlobalsPrelude,
} from "./codemode-execution";
import {
	addPlatformAliasGroups,
	buildLazyNamespaceGroups,
	withLegacyNamespaceAliases,
} from "./codemode-namespace-groups";
import {
	writeCodeModeLog,
	codeModeTailContext,
	writeCodeModeAnalytics,
	codeModeCatalogSize,
	callerOrganizationMetadata,
} from "./codemode-telemetry";
import { TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS } from "@tedix/api-contract/schemas/tedi-durable-code";
import { boundCodeModeLogs } from "@tedix/tedi-codemode-core/bounded-result";
import {
	codeModeResultOwner,
	createCodeModeResultStore,
} from "./codemode-result-store";
import {
	type DynamicWorkerExecutor,
	resolveProvider,
	type ResolvedProvider,
} from "@cloudflare/codemode";
import { createGatewayCodeModeExecutor } from "./codemode-worker";
import { IdenticalFailureBudget } from "@tedix/tedi-codemode-core/failure-budget";
import {
	codeModeCollisionOwners,
	CODEMODE_TOOL_COUNT,
	CODEMODE_NAMESPACE,
	projectedToolIdentity,
} from "./codemode-catalog-entries";
import {
	FLOW_TOOL_COUNT,
	FLOW_NAMESPACE,
	buildFlowProvider,
} from "./codemode-flow";
import { registerFlowWatchTask } from "./flow-watch-task";
import { UI_NAMESPACE, buildUiProvider } from "./codemode-ui";
import { resolveLazyCatalogProvider } from "./codemode-catalog";
import { catalogToolCallables } from "./codemode-catalog-authorization";
import {
	CONNECT_PLATFORM_NAMESPACE,
	connectPlatformMounts,
	platformCallableOwners,
} from "./codemode-connect-platform";
import { extractCodeModeExecutionNamespacesFromCode } from "./code-mode-namespaces";
import { configuredAggregateNamespaces } from "./aggregate-namespaces";
import {
	CodeModeAuthorizationError,
	evaluateMcpToolScopeAuthorization,
} from "./codemode-auth";
import {
	insufficientScopeChallenge,
	isGrantablePermissionScope,
	MCP_WWW_AUTHENTICATE_META_KEY,
} from "./scope-challenge";
import { buildCompactTypes } from "@tedix/mcp-shared/compact-types";
import { CREDENTIAL_MISSING_META_KEY } from "@tedix/mcp-shared/tool-result";
import {
	buildCodeModeDescription,
	MAX_CODEMODE_DESCRIPTION_CHARS,
} from "./codemode-guidance";
import {
	isNonPayingConnection,
	CONNECT_PAYMENT_DENIED,
	codeModeInputSchema,
	codeModeOutputSchema,
	hasPaymentProof,
} from "./connect-payment-policy";
import { codeModeToolMeta } from "./codemode-security";
import { resolveToolRequestMeta } from "./tool-registration";
import {
	type McpEvent,
	buildCallerAuditMetadata,
	trackMcpEvent,
	emitMcpAuditEvent,
} from "./utils/analytics";
import {
	attachCodeModeReadObservations,
	buildPaymentExtra,
	findPaymentRequiredMeta,
	stripUpstreamCodeFailurePrefix,
	serializeCodeModeResult,
	shapeCodeModeResultWithHandle,
	resolveCodeModeResultBudget,
	codeModeResultMeta,
	codeModeReadObservationMeta,
	codeModeCollectionReadMeta,
	CODE_MODE_RECEIPT_META_KEY,
	CONNECTED_CREDENTIAL_META_KEY,
} from "./codemode-results";
import {
	ownerHostAuditMetadata,
	resolveCodeModeOwnerHostSession,
	OwnerHostSessionError,
} from "./owner-host-session";
import { runWithTelemetrySpan } from "@tedix/worker-kit/telemetry";
import {
	dispatchCodeModeCall,
	literalCodeModeCall,
	type StatelessCodeModeRunResult,
	runStatelessCodeMode,
} from "@tedix/tedi-codemode-core/run-stateless-code";
import type { ModelAuthoredLoaderCall } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { tracing } from "@tedix/worker-kit/tracing";
import {
	buildPaymentRequiredResult,
	X402_PAYMENT_RESPONSE_META_KEY,
} from "@tedix/mcp-shared/payment";
import {
	enrichUnmountedNamespaceError,
	enrichToolNotFoundError,
} from "./codemode-discovery";
import {
	structuredResultIdentity,
	structuredUiResultProjection,
} from "@tedix/mcp-shared/result-identity";
import { buildCodeModeExecutionReceipt } from "@tedix/api-contract/schemas/execution-evidence";
import { listContractMcpRoutes } from "@tedix/api-contract/utils/contract-routers";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	READ_OBSERVATION_META_KEY,
	READ_OBSERVATIONS_META_KEY,
	READ_COLLECTION_META_KEY,
	READ_COLLECTIONS_META_KEY,
} from "@tedix/mcp-shared/read-observation-receipt";

const UI_TOOL_COUNT = 5;

const MAX_INLINE_COMPACT_TYPE_TOOLS = 300;

function createExecutionRefs(): CodeModeExecutionRefs {
	return {
		authorizationDenial: undefined,
		secretEgressError: undefined,
		approvalResult: undefined,
		approvalExtra: undefined,
		approvalSource: undefined,
		replayUnsafeBuiltinCalls: 0,
		executionId: undefined,
		paymentExtra: undefined,
		paymentResponses: [],
		rpcCallCount: 0,
		innerPayloadChars: 0,
		payloadBudgetRefusalRecorded: false,
		credentialMissingCalls: 0,
		rpcNamespaces: new Set(),
		returnedOpaqueByNamespace: new Map(),
		sideEffectQueue: Promise.resolve(),
		failureBudget: new IdenticalFailureBudget(),
		discoverCalls: 0,
		discoverParameterRequests: 0,
		discoverResultChars: 0,
		workerLoads: 0,
		toolReceipts: [],
		trust: { untrusted: new Set(), trusted: new Set() },
		skillWorkflowRunIds: new Set(),
		readObservations: [],
		collectionReads: [],
		ownerHostSession: undefined,
	};
}

/**
 * Routes that stay open to an organization at its credit limit (`mcp.metered`
 * is false): billing reads and writes that recover it.
 */
let creditExemptEndpoints: ReadonlySet<string> | undefined;
function isCreditExemptEndpoint(endpoint: string): boolean {
	creditExemptEndpoints ??= new Set(
		[...listContractMcpRoutes()]
			.filter(([, mcp]) => mcp.metered === false)
			.map(([path]) => path),
	);
	return creditExemptEndpoints.has(endpoint);
}

/**
 * A direct call that needs no credits: discovery, the runtime identity
 * read, or a billing call that reads or lifts the organization's credit
 * limit, including the whole-organization usage reset.
 * A platform alias (`tedix.<tool>`, or `billing.<tool>` on Connect) is
 * checked as the tool it runs.
 */
function skipsCreditAdmission(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	platformOwners: ReadonlyMap<string, string>,
	callable: string,
	args: string,
): boolean {
	if (
		callable.startsWith("discover.") ||
		callable === `${CODEMODE_NAMESPACE}.__runtime`
	)
		return true;
	let input: unknown;
	try {
		[input] = JSON.parse(args) as unknown[];
	} catch {
		return false;
	}
	callable = platformOwners.get(callable) ?? callable;
	const endpoints = [...serverCtx.loadedTools]
		.filter(
			([toolId, tool]) =>
				projectedToolIdentity(toolId, tool, namespaceOverrides).ownerKey ===
				callable,
		)
		.map(([, tool]) =>
			tool.config?.transport === "rpc" &&
			typeof tool.config.endpoint === "string"
				? tool.config.endpoint
				: undefined,
		);
	if (endpoints.length === 0) return false;
	if (
		endpoints.every((endpoint) => endpoint && isCreditExemptEndpoint(endpoint))
	)
		return true;
	if (!endpoints.every((endpoint) => endpoint === "billing/resetCreditUsage"))
		return false;
	return isRecord(input) && input.subjectKind === "organization";
}

// =============================================================================
// REGISTRATION
// =============================================================================

/**
 * Register the unified Code Mode `code` tool on an McpServer.
 *
 * All app tools are grouped by namespace and exposed as typed
 * methods in a single sandbox execution. A `catalog.*` namespace
 * provides tool discovery.
 *
 * Namespaces are auto-derived from endpoint prefixes. Per-app
 * overrides via mcpConfig.codeModeNamespaces in D1.
 *
 * Returns false if LOADER binding is not available (fallback to standard tools).
 */
export async function registerCodeModeTools(
	server: McpServer,
	serverCtx: ServerContext,
	enrichDiscovery?: () => Promise<void>,
): Promise<boolean> {
	const env = serverCtx.env;

	if (!isCodeModeAvailable(env as unknown as Record<string, unknown>)) {
		writeCodeModeLog(() =>
			console.warn(
				"[MCP] Code Mode requested but LOADER binding not available. Falling back to standard tools.",
			),
		);
		return false;
	}

	const loader = env.LOADER as WorkerLoader;
	const mcpConfig = serverCtx.appMetadata?.mcpConfig as
		| Record<string, unknown>
		| undefined;
	const timeout =
		(mcpConfig?.codeModeTimeout as number | undefined) ??
		TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS;
	// Per-app override for the model-facing result token budget (D1
	// mcpConfig.codeModeResultMaxTokens). Defaults to the Tedix 3,000-token cap
	// (DEFAULT_CODEMODE_RESULT_MAX_TOKENS); an oversized result is kept whole behind a
	// `__tedix_result_handle` envelope (paged via discover.read_result), or
	// comes back as a detectable `__tedix_truncated` envelope when it cannot be
	// stored — never a bare clipped string.
	const resultTruncationOptions = resolveCodeModeResultBudget(serverCtx);
	const namespaceOverrides = mcpConfig?.codeModeNamespaces as
		| Record<string, string>
		| undefined;
	const modules = mcpConfig?.codeModeModules as
		| Record<string, string>
		| undefined;

	const collisionOwners = codeModeCollisionOwners(
		serverCtx,
		namespaceOverrides,
	);
	for (const [ownerKey, owners] of collisionOwners) {
		writeCodeModeLog(() =>
			console.warn(
				JSON.stringify({
					component: "mcp.codemode",
					event: "tool_collision_quarantined",
					ownerKey,
					owners,
				}),
			),
		);
	}
	const collisionKeys = new Set(collisionOwners.keys());
	const catalogSize = env.CODEMODE_ANALYTICS
		? codeModeCatalogSize(serverCtx, namespaceOverrides, collisionKeys)
		: undefined;

	// Build namespace groups from D1 tools. Every owner of an ambiguous
	// projected key is quarantined; choosing one by insertion order would route
	// a model call to the wrong installed app.
	const platformOwners = platformCallableOwners(
		serverCtx,
		namespaceOverrides,
		collisionKeys,
	);
	const createExecution = () => {
		const refs = createExecutionRefs();
		const groups = buildLazyNamespaceGroups(
			serverCtx,
			namespaceOverrides,
			refs,
			collisionKeys,
		);
		const aliasOnly = addPlatformAliasGroups(groups, platformOwners);
		return { refs, groups, aliasOnly };
	};
	// Registration already needs the namespace index. Reuse it for the first
	// call, then give subsequent calls their own refs, even after a timeout.
	const initialExecution = createExecution();
	let firstExecution: typeof initialExecution | undefined = initialExecution;
	const platformMounts = connectPlatformMounts(serverCtx);
	const platformGroup = platformMounts
		? initialExecution.groups.get(CONNECT_PLATFORM_NAMESPACE)
		: undefined;
	// Describe Connect's `tedix` namespace; other aliases stay callable but
	// unlisted, like the tools they forward to.
	const namespaceGroups = new Map(
		[...initialExecution.groups].filter(
			([ns]) =>
				!initialExecution.aliasOnly.has(ns) ||
				(platformMounts && ns === CONNECT_PLATFORM_NAMESPACE),
		),
	);
	const hiddenMounts = [...namespaceGroups].filter(([ns]) =>
		platformMounts?.byNamespace.has(ns),
	);
	const appToolCount = serverCtx.loadedTools.size;
	const quarantinedToolCount = [...collisionOwners.values()].reduce(
		(sum, owners) => sum + owners.length,
		0,
	);
	const exposedToolCount =
		appToolCount -
		quarantinedToolCount +
		Object.keys(platformGroup?.fns ?? {}).length -
		hiddenMounts.reduce(
			(sum, [, group]) => sum + Object.keys(group.fns).length,
			0,
		) +
		UI_TOOL_COUNT +
		CODEMODE_TOOL_COUNT +
		FLOW_TOOL_COUNT;
	const namespaceCount = new Set([
		...[...namespaceGroups.keys()].filter(
			(ns) => !platformMounts?.byNamespace.has(ns),
		),
		UI_NAMESPACE,
		CODEMODE_NAMESPACE,
		FLOW_NAMESPACE,
	]).size;
	const moduleNames = modules ? Object.keys(modules) : [];

	// Potential namespaces from aggregate config vs bindings actually mounted.
	// The difference supports discovery guidance, but does not identify why a
	// namespace is absent (for example, explicit filters or resolution failure).
	const knownAggregateNamespaces = configuredAggregateNamespaces(
		mcpConfig ?? null,
	);
	const mountedNamespaces = new Set<string>([
		...initialExecution.groups.keys(),
		"discover",
		CODEMODE_NAMESPACE,
		UI_NAMESPACE,
		FLOW_NAMESPACE,
	]);

	// Per-tool compact types are inlined only when they fit the description
	// budget. Large aggregate servers rely on discovery, so skip generating
	// types that would be discarded.
	const shouldInlineCompactTypes =
		exposedToolCount <= MAX_INLINE_COMPACT_TYPE_TOOLS;
	const compactTypes = shouldInlineCompactTypes
		? buildCompactTypes(namespaceGroups)
		: "";
	const smallCatalogNamespaces =
		shouldInlineCompactTypes && !platformMounts
			? [
					...[...namespaceGroups].map(
						([ns, group]) => `${ns} (${Object.keys(group.fns).length})`,
					),
					`${CODEMODE_NAMESPACE} (${CODEMODE_TOOL_COUNT})`,
					`${UI_NAMESPACE} (${UI_TOOL_COUNT})`,
					`${FLOW_NAMESPACE} (${FLOW_TOOL_COUNT})`,
				]
					.join(", ")
					.slice(0, 500)
			: undefined;

	const { description, compactTypesInlined } = buildCodeModeDescription({
		toolCount: exposedToolCount,
		namespaceCount,
		smallCatalogNamespaces,
		moduleNames,
		compactTypes,
		connectionAppSlug: serverCtx.connectionAppSlug ?? serverCtx.appSlug,
		timeoutMs: timeout,
	});

	writeCodeModeLog(() =>
		console.log(
			`[MCP] Code Mode description: compactTypes=${compactTypes.length} compactTypesInlined=${compactTypesInlined} total=${description.length} budget=${MAX_CODEMODE_DESCRIPTION_CHARS}`,
		),
	);

	// Register single unified code tool
	server.registerTool(
		"code",
		{
			description,
			annotations: CODE_MODE_TOOL_ANNOTATIONS,
			_meta: codeModeToolMeta(mcpConfig),
			outputSchema: codeModeOutputSchema,
			inputSchema: codeModeInputSchema(
				serverCtx.connectionAppSlug ?? serverCtx.appSlug,
			),
		},
		async (input, ctx?: McpCtx) => {
			const signal = ctx?.mcpReq?.signal;
			signal?.throwIfAborted();
			const { payment } = input;
			const extra = {
				_meta: resolveToolRequestMeta(
					ctx?.mcpReq?._meta,
					serverCtx.requestMeta,
				),
			};
			if (
				isNonPayingConnection(
					serverCtx.connectionAppSlug ?? serverCtx.appSlug,
				) &&
				hasPaymentProof(payment, extra._meta)
			) {
				return {
					isError: true,
					content: [{ type: "text" as const, text: CONNECT_PAYMENT_DENIED }],
				};
			}
			const {
				code: source,
				invocation,
				agentSessionId,
			} = codeModeInputSchema(
				serverCtx.connectionAppSlug ?? serverCtx.appSlug,
			).parse(input);
			// Keep the approval request binding compatible with existing retries.
			const code =
				source ??
				`async () => await ${invocation!.callable}(JSON.parse(${JSON.stringify(JSON.stringify(invocation!.args))}))`;
			const { refs: executionRefs, groups } =
				firstExecution ?? createExecution();
			firstExecution = undefined;
			executionRefs.signal = signal;
			const execStart = Date.now();
			const executionId = crypto.randomUUID();
			const waitUntil = serverCtx.ctx.waitUntil.bind(serverCtx.ctx);
			const organizationId = serverCtx.app.organizationId;

			const emitExecTelemetry = (
				success: boolean,
				failure?: string,
				resultMetrics?: {
					resultChars: number;
					resultTokensApprox: number;
					resultTruncated: boolean;
				},
			) => {
				// The database boundary has the useful cause. The Drizzle wrapper
				// may carry SQL and values even after crossing the sandbox as text.
				const errorMsg = failure?.includes("Failed query:")
					? "Database query failed"
					: failure;
				const durationMs = Date.now() - execStart;
				const toolCount = executionRefs.rpcCallCount;
				const accessedNamespaceCount = executionRefs.rpcNamespaces.size;
				const discoverCalls = executionRefs.discoverCalls;
				const discoverParameterRequests =
					executionRefs.discoverParameterRequests;
				const discoverResultChars = executionRefs.discoverResultChars;
				writeCodeModeLog(() =>
					console.log(
						JSON.stringify({
							_cm: "exec",
							...codeModeTailContext(serverCtx, executionId),
							toolCount,
							namespaceCount: accessedNamespaceCount,
							totalDurationMs: durationMs,
							executionMode: invocation ? "structured" : "javascript",
							codeLength: code.length,
							// Cost-shape telemetry: what the model
							// actually re-reads, and how it discovered. Without these payload
							// amplification is invisible server-side.
							discoverCalls,
							discoverParameterRequests,
							discoverResultChars,
							workerLoads: executionRefs.workerLoads,
							// Spreading undefined is a no-op, so no fallback object needed.
							...resultMetrics,
							success,
							...(errorMsg && { error: errorMsg.slice(0, 200) }),
						}),
					),
				);
				writeCodeModeAnalytics(serverCtx, {
					eventType: "exec",
					appId: serverCtx.appId,
					appSlug: serverCtx.appSlug,
					organizationId,
					toolName: "code",
					errorCode: errorMsg?.slice(0, 200),
					sessionId: codeModeAnalyticsSessionId(serverCtx.callerIdentity),
					userId: serverCtx.callerIdentity?.userId,
					tediId: serverCtx.callerIdentity?.tediId,
					authType: serverCtx.callerIdentity?.authType,
					executionId,
					traceId: serverCtx.traceId,
					durationMs,
					codeLength: code.length,
					toolCount,
					namespaceCount: accessedNamespaceCount,
					discoverCalls,
					discoverParameterRequests,
					discoverResultChars,
					workerLoads: executionRefs.workerLoads,
					...catalogSize,
					resultChars: resultMetrics?.resultChars,
					resultTokensApprox: resultMetrics?.resultTokensApprox,
					resultTruncated: resultMetrics?.resultTruncated,
					success,
				});

				const event: McpEvent = {
					timestamp: new Date().toISOString(),
					eventType: "code_exec",
					appId: serverCtx.appId,
					appSlug: serverCtx.appSlug,
					organizationId,
					toolName: "code",
					traceId: serverCtx.traceId,
					executionId,
					userId: serverCtx.callerIdentity?.userId,
					tediId: serverCtx.callerIdentity?.tediId,
					clientId: serverCtx.callerIdentity?.clientId,
					authType: serverCtx.callerIdentity?.authType,
					durationMs,
					success,
					toolInputSize: code.length,
					...(errorMsg && { errorMessage: errorMsg.slice(0, 500) }),
					metadata: {
						...buildCallerAuditMetadata(serverCtx.callerIdentity),
						...(serverCtx.personalAgentSession
							? personalAgentAuditMetadata(serverCtx.personalAgentSession)
							: {}),
						...ownerHostAuditMetadata(executionRefs.ownerHostSession),
						...callerOrganizationMetadata(serverCtx),
						toolCount: exposedToolCount,
						namespaceCount,
					},
				};
				trackMcpEvent(serverCtx.env, event);
				emitMcpAuditEvent(serverCtx.env, event, waitUntil);
			};

			// This receipt comes from the trusted dispatch gate, never sandbox text.
			// Only an untouched program may be replayed by the host after OAuth.
			const authorizationFailure = () => {
				const denial = executionRefs.authorizationDenial;
				if (!denial) return undefined;
				// The challenge can trigger a replay of the entire program, so omit
				// it after earlier calls may have caused side effects. Keep the
				// missing permission in the text and receipts for manual recovery.
				// Internal gate labels are not grantable permissions.
				const grantableMissing = denial.missingScopes.filter(
					isGrantablePermissionScope,
				);
				const replaySafe =
					executionRefs.rpcCallCount === 0 &&
					executionRefs.replayUnsafeBuiltinCalls === 0;
				const failure = {
					...denial.failure,
					hint: replaySafe
						? denial.failure.hint
						: `Review the execution receipts before retrying this program. ${denial.failure.hint}`,
				};
				return attachCodeModeReadObservations(
					{
						isError: true,
						content: [
							{
								type: "text" as const,
								text: `${failure.message} ${failure.hint}`,
							},
						],
						structuredContent: {
							executionId,
							...failure,
							requiredScopes: denial.requiredScopes,
							missingScopes: denial.missingScopes,
							toolReceipts: executionRefs.toolReceipts,
							dispatchedCalls: executionRefs.rpcCallCount,
							replayUnsafeBuiltinCalls: executionRefs.replayUnsafeBuiltinCalls,
						},
						...(grantableMissing.length > 0 &&
						replaySafe &&
						failure.error !== "delegated_work_tool_denied"
							? {
									_meta: {
										[MCP_WWW_AUTHENTICATE_META_KEY]: [
											insufficientScopeChallenge({
												heldScopes: serverCtx.callerIdentity?.scopes ?? [],
												missingScopes: grantableMissing,
												errorDescription:
													"Additional Tedix access is required.",
											}),
										],
									},
								}
							: {}),
					},
					executionRefs.readObservations,
					executionRefs.collectionReads,
				);
			};
			const compactReceiptMeta = () => {
				const { toolReceipts, credentialReceipts = [] } = executionRefs;
				if (
					!credentialReceipts.length &&
					(!toolReceipts.length ||
						toolReceipts.some((receipt) => !receipt.readOnly))
				)
					return {};
				const credentials = credentialReceipts.slice(0, 100);
				return {
					[CODE_MODE_RECEIPT_META_KEY]: {
						executionId,
						...(credentials.length ? { credentials } : {}),
						...(credentialReceipts.length > credentials.length
							? {
									credentialsOmitted:
										credentialReceipts.length - credentials.length,
								}
							: {}),
					},
				};
			};
			const failureMetadata = () => {
				const meta = {
					...compactReceiptMeta(),
					...(executionRefs.toolReceipts.length > 0 &&
					executionRefs.credentialMissingCalls ===
						executionRefs.toolReceipts.length
						? { [CREDENTIAL_MISSING_META_KEY]: true }
						: {}),
				};
				return Object.keys(meta).length ? { _meta: meta } : {};
			};
			const secretEgressFailure = () => {
				const detail = executionRefs.secretEgressError;
				if (!detail) return undefined;
				const errorMeta = {
					...(detail.code ? { code: detail.code } : {}),
					...(detail.status !== undefined ? { status: detail.status } : {}),
					...(detail.retryable !== undefined
						? { retryable: detail.retryable }
						: {}),
				};
				return attachCodeModeReadObservations(
					{
						content: [
							{
								type: "text" as const,
								text: `Execution error: ${detail.message}`,
							},
						],
						isError: true,
						structuredContent: {
							executionId,
							error: detail.message,
							...errorMeta,
						},
						...(Object.keys(errorMeta).length > 0
							? { _meta: { "tedix/error": errorMeta } }
							: {}),
					},
					executionRefs.readObservations,
					executionRefs.collectionReads,
				);
			};

			const resolvedCatalog = resolveLazyCatalogProvider(
				serverCtx,
				namespaceOverrides,
				executionRefs,
				collisionKeys,
				enrichDiscovery,
			);
			const resolvedUiProvider = resolveProvider(buildUiProvider(serverCtx));
			for (const name of [
				"create_view",
				"create_mcp_app",
				"create_health_sweep",
			]) {
				const execute = resolvedUiProvider.fns[name];
				if (!execute) continue;
				resolvedUiProvider.fns[name] = (...args: unknown[]) =>
					runSerializedSideEffect(executionRefs, async () => {
						if (executionRefs.approvalResult)
							throw new Error("Destructive approval pending");
						executionRefs.replayUnsafeBuiltinCalls++;
						return execute(...args);
					});
			}
			const resolvedRuntimeProvider = resolveProvider(
				buildRuntimeProvider(serverCtx, executionRefs, () => ({
					modules: moduleNames,
					namespaceCount,
					toolCount: exposedToolCount,
				})),
			);

			const resolvedFlowProvider = resolveProvider(
				buildFlowProvider(
					groups,
					(namespace, toolName) => {
						const owner = [...serverCtx.loadedTools].find(([toolId, tool]) => {
							const identity = projectedToolIdentity(
								toolId,
								tool,
								namespaceOverrides,
							);
							return (
								identity.safeName === toolName &&
								identity.namespace === namespace
							);
						});
						if (!owner)
							throw new Error(
								`flow: ${namespace}.${toolName} has no mounted owner`,
							);
						const decision = evaluateMcpToolScopeAuthorization(
							serverCtx,
							owner[1],
							namespace,
						);
						if (!decision.authorized) {
							const denial = new CodeModeAuthorizationError({
								...decision,
								toolId: `${namespace}.${toolName}`,
							});
							executionRefs.authorizationDenial ??= denial;
							throw denial;
						}
					},
					async (runId) =>
						serverCtx.appId && organizationId
							? registerFlowWatchTask({
									env: serverCtx.env,
									orgId: organizationId,
									appId: serverCtx.appId,
									runId,
								})
							: null,
				),
			);

			const builtins = [
				resolvedCatalog,
				resolvedRuntimeProvider,
				resolvedUiProvider,
				resolvedFlowProvider,
			];
			const builtinNames = new Set(builtins.map((provider) => provider.name));
			let executionProviders: ResolvedProvider[] | undefined;
			const getExecutionProviders = () =>
				(executionProviders ??= [
					...builtins,
					...buildProviders(
						withLegacyNamespaceAliases(
							serverCtx,
							namespaceOverrides,
							collisionKeys,
							groups,
						),
					),
				]);
			const getAllCallables = () => [
				...builtins.flatMap((provider) =>
					Object.keys(provider.fns).map((name) => `${provider.name}.${name}`),
				),
				...catalogToolCallables(serverCtx, namespaceOverrides, collisionKeys),
			];

			try {
				try {
					executionRefs.ownerHostSession =
						await resolveCodeModeOwnerHostSession({
							agentSessionId,
							caller: serverCtx.callerIdentity,
							bearerToken: serverCtx.bearerToken,
							env: serverCtx.env,
							appOrganizationId: organizationId,
						});
				} catch (error) {
					const message =
						error instanceof OwnerHostSessionError
							? error.message
							: "agentSessionId could not be verified";
					emitExecTelemetry(false, message);
					return {
						content: [
							{ type: "text" as const, text: `Execution error: ${message}` },
						],
						isError: true,
						structuredContent: { executionId, error: message },
					};
				}
				executionRefs.executionId = executionId;
				executionRefs.approvalExtra = extra;
				executionRefs.approvalSource = code;
				executionRefs.paymentExtra = buildPaymentExtra(extra, payment);
				// Workers custom spans are beta: diagnostic timing only, never an
				// SLO gate or proof artifact. IDs identify the execution; code and
				// returned values stay out of span attributes.
				const result = await runWithTelemetrySpan<StatelessCodeModeRunResult>(
					(callback) => tracing.enterSpan("tedix.mcp.code_exec", callback),
					async (span) => {
						span.setAttribute("tedix.trace_id", serverCtx.traceId);
						span.setAttribute("tedix.app_id", serverCtx.appId);
						span.setAttribute("tedix.execution_id", executionId);
						let direct:
							| {
									callable: string;
									fn: ResolvedProvider["fns"][string];
									args: string;
							  }
							| undefined;
						let providers: ResolvedProvider[] = [];
						let workerProviders = (selected: ResolvedProvider[]) => selected;
						if (invocation) {
							const [namespace, name] = invocation.callable.split(".");
							// Built-in helpers win over a same-named tool namespace, as
							// they do in a program; provider names are otherwise unique.
							const match = getExecutionProviders().find(
								(provider) =>
									provider.name === namespace &&
									Object.hasOwn(provider.fns, name!),
							);
							if (!match)
								return {
									result: undefined,
									error: "Structured callable is unavailable",
								};
							direct = {
								callable: invocation.callable,
								fn: match.fns[name!]!,
								args: JSON.stringify([invocation.args]),
							};
						} else {
							const executionNamespaces =
								extractCodeModeExecutionNamespacesFromCode(code);
							const builtinsOnly =
								executionNamespaces !== null &&
								[...executionNamespaces].every((name) =>
									builtinNames.has(name),
								);
							const allProviders = builtinsOnly
								? builtins
								: getExecutionProviders();
							const unknownNamespace =
								executionNamespaces &&
								[...executionNamespaces].some(
									(name) =>
										!allProviders.some((provider) => provider.name === name),
								);
							providers =
								executionNamespaces === null || unknownNamespace
									? allProviders
									: allProviders.filter(
											(provider) =>
												builtinNames.has(provider.name) ||
												executionNamespaces.has(provider.name),
										);
							// Only the sandbox needs transport preludes. Keep plain provider
							// bindings available for literal dispatch.
							workerProviders = (selected) => {
								const globalsPrelude = namespaceGlobalsPrelude(
									allProviders.map((provider) => provider.name),
								);
								return selected.map((provider) =>
									provider.name === "discover"
										? {
												...provider,
												prelude: [provider.prelude, globalsPrelude]
													.filter(Boolean)
													.join("\n"),
											}
										: builtinNames.has(provider.name)
											? provider
											: withInnerErrorTransport(provider),
								);
							};
							direct = literalCodeModeCall(code, providers);
						}
						const run = (onLoad: (call: ModelAuthoredLoaderCall) => void) =>
							direct
								? dispatchCodeModeCall(
										direct.fn,
										direct.args,
										timeout,
										`Execution timed out after ${timeout}ms`,
									)
								: runStatelessCodeMode({
										code,
										executor: {
											execute: (
												...args: Parameters<DynamicWorkerExecutor["execute"]>
											) =>
												createGatewayCodeModeExecutor(
													{ loader, timeout, modules },
													{
														organizationId,
														appId: serverCtx.appId,
														caller: serverCtx.callerIdentity,
														ownerHostSessionId:
															executionRefs.ownerHostSession?.sessionId,
													},
													(call) => {
														executionRefs.workerLoads += 1;
														onLoad(call);
													},
												).execute(
													args[0],
													Array.isArray(args[1])
														? workerProviders(args[1])
														: args[1],
												),
										},
										providers,
									});
						// Discovery and billing recovery must work at the credit limit;
						// the API still decides who may read billing or lift the limit.
						if (
							direct &&
							skipsCreditAdmission(
								serverCtx,
								namespaceOverrides,
								platformOwners,
								direct.callable,
								direct.args,
							)
						)
							return run(() => {});
						// Every other run passes credit admission; one without a Worker
						// load settles at zero credits.
						return executeMeteredCodeMode({
							env: serverCtx.env,
							organizationId,
							executionId,
							caller: serverCtx.callerIdentity,
							agentSessionId: executionRefs.ownerHostSession?.sessionId ?? null,
							execute: run,
						});
					},
				);
				if (executionRefs.approvalResult) return executionRefs.approvalResult;
				const scopeFailure = authorizationFailure();
				if (scopeFailure) {
					emitExecTelemetry(false, executionRefs.authorizationDenial!.message);
					return scopeFailure;
				}
				const secretFailure = secretEgressFailure();
				if (secretFailure) {
					emitExecTelemetry(false, executionRefs.secretEgressError!.message);
					return secretFailure;
				}
				const paymentResponses = executionRefs.paymentResponses;

				const paymentRequired = findPaymentRequiredMeta(result.result);
				if (paymentRequired) {
					emitExecTelemetry(
						false,
						`Payment required for inner tool "${paymentRequired.toolId}"`,
					);
					return attachCodeModeReadObservations(
						buildPaymentRequiredResult(paymentRequired),
						executionRefs.readObservations,
						executionRefs.collectionReads,
					);
				}

				// The Cloudflare codemode SDK never throws on a thrown
				// JS/ReferenceError inside executed code — it returns
				// `{ result: undefined, error: <msg> }`. Without this guard the
				// success path below shapes `undefined` into a silent
				// `result: null` and reports the run as succeeded.
				if (result.error) {
					const enrichedError = enrichUnmountedNamespaceError(
						enrichToolNotFoundError(
							stripUpstreamCodeFailurePrefix(result.error),
							getAllCallables,
						),
						knownAggregateNamespaces,
						mountedNamespaces,
						serverCtx.requestedCodeModeNamespaces,
					);
					emitExecTelemetry(false, enrichedError);
					return attachCodeModeReadObservations(
						{
							content: [
								{
									type: "text" as const,
									text: `Execution error: ${enrichedError}`,
								},
							],
							isError: true,
							structuredContent: {
								executionId,
								error: enrichedError,
							},
							...failureMetadata(),
						},
						executionRefs.readObservations,
						executionRefs.collectionReads,
					);
				}

				// The result token budget (default 6k tokens ≈ 24k indented chars) is
				// a MODEL prompt bound. A skill-runtime service-binding caller
				// (skillRunId identity) is a machine consumer whose transport already
				// enforces its own byte cap — clipping here would bound a bound.
				// Model-facing callers get a `__tedix_result_handle` envelope on
				// overflow (full value kept, paged via discover.read_result), or the
				// detectable `__tedix_truncated` envelope when it cannot be stored.
				const modelResult = serverCtx.callerIdentity?.skillRunId
					? serializeCodeModeResult(result.result)
					: await shapeCodeModeResultWithHandle(result.result, {
							store: createCodeModeResultStore(
								serverCtx.env,
								codeModeResultOwner(serverCtx),
							),
							executionId,
							options: resultTruncationOptions,
						});
				const baseIdentity = structuredResultIdentity(result.result);
				const resultIdentity =
					executionRefs.skillWorkflowRunIds.size > 0
						? {
								...(baseIdentity ?? {}),
								skillWorkflowRuns: [...executionRefs.skillWorkflowRunIds],
							}
						: baseIdentity;
				const resultProjection = structuredUiResultProjection(result.result);
				const executionReceipt = executionRefs.toolReceipts.some(
					(receipt) => !receipt.readOnly,
				)
					? buildCodeModeExecutionReceipt(executionRefs.toolReceipts)
					: null;
				// Failed inner calls surface by name and cause on the outer result:
				// programs return hand-built projections that swallow ok:false inner
				// envelopes, so without this an audit has to stringify every inner
				// result to find (e.g.) a scope denial.
				const failedReceipts = executionRefs.toolReceipts.filter(
					(receipt) =>
						receipt.status === "failed" || receipt.status === "canceled",
				);
				const innerFailures = failedReceipts.slice(0, 10).map((receipt) => ({
					tool: receipt.operation,
					...(receipt.error ? { error: receipt.error } : {}),
				}));
				// A plausible-looking `result` read first hides failed inner calls
				// (agents report "0 items" or success). Failures therefore precede
				// the result, `partial` flags the run, and a run where every inner
				// call failed is an MCP error.
				const allInnerCallsFailed =
					failedReceipts.length > 0 &&
					failedReceipts.length === executionRefs.toolReceipts.length;
				const output: Record<string, unknown> = {
					executionId,
					...(innerFailures.length > 0
						? { partial: true, failures: innerFailures }
						: {}),
					result: modelResult ?? null,
					...(resultIdentity ? { resultIdentity } : {}),
					...(resultProjection ? { resultProjection } : {}),
					...(executionReceipt ? { completionEvidence: executionReceipt } : {}),
					...(executionRefs.trust.untrusted.size ||
					executionRefs.trust.trusted.size
						? {
								trust: {
									untrusted: [...executionRefs.trust.untrusted],
									trusted: [...executionRefs.trust.trusted],
								},
							}
						: {}),
					...(executionRefs.toolReceipts.some(
						(receipt) => receipt.actionReceipt,
					)
						? {
								actionReceipts: executionRefs.toolReceipts.flatMap((receipt) =>
									receipt.actionReceipt ? [receipt.actionReceipt] : [],
								),
							}
						: {}),
				};
				if (result.logs?.length) {
					output.logs = boundCodeModeLogs(result.logs, resultTruncationOptions);
				}
				// Serialized ONCE: this exact text is both the returned content and
				// the measured response size, so telemetry can never drift from what
				// the model was actually sent.
				const outputText = JSON.stringify(output);
				emitExecTelemetry(true, undefined, {
					resultChars: outputText.length,
					// Same chars-per-token heuristic as the truncation budget.
					resultTokensApprox: Math.ceil(outputText.length / 4),
					// Either bound replaced the full value in the model's view.
					resultTruncated:
						isRecord(modelResult) &&
						(modelResult.__tedix_truncated === true ||
							modelResult.__tedix_result_handle === true),
				});
				const paymentResponseMeta =
					paymentResponses.length === 0
						? undefined
						: paymentResponses.length === 1
							? paymentResponses[0]
							: { settled: true, payments: paymentResponses };
				const projectedMeta = codeModeResultMeta(result.result) ?? {};
				delete projectedMeta[READ_OBSERVATION_META_KEY];
				delete projectedMeta[READ_OBSERVATIONS_META_KEY];
				delete projectedMeta[READ_COLLECTION_META_KEY];
				delete projectedMeta[READ_COLLECTIONS_META_KEY];
				delete projectedMeta[CREDENTIAL_MISSING_META_KEY];
				delete projectedMeta[CODE_MODE_RECEIPT_META_KEY];
				delete projectedMeta[CONNECTED_CREDENTIAL_META_KEY];
				const resultMeta = {
					...projectedMeta,
					...compactReceiptMeta(),
					...codeModeReadObservationMeta(executionRefs.readObservations),
					...codeModeCollectionReadMeta(executionRefs.collectionReads),
					...(paymentResponseMeta
						? { [X402_PAYMENT_RESPONSE_META_KEY]: paymentResponseMeta }
						: {}),
				};

				// MCP 2025-06-18: structured results SHOULD also carry the serialized
				// JSON as text, for clients that only read `content`.
				return {
					content: [
						{
							type: "text" as const,
							text: outputText,
						},
					],
					structuredContent: output,
					...(allInnerCallsFailed ? { isError: true } : {}),
					...(Object.keys(resultMeta).length > 0 ? { _meta: resultMeta } : {}),
				};
			} catch (error) {
				if (executionRefs.approvalResult) return executionRefs.approvalResult;
				const scopeFailure = authorizationFailure();
				if (scopeFailure) {
					emitExecTelemetry(false, executionRefs.authorizationDenial!.message);
					return scopeFailure;
				}
				const secretFailure = secretEgressFailure();
				if (secretFailure) {
					emitExecTelemetry(false, executionRefs.secretEgressError!.message);
					return secretFailure;
				}
				const rawError = error instanceof Error ? error.message : String(error);
				// "Tool not found" guesses get nearest-callable suggestions so the
				// model self-corrects instead of retrying name variants.
				const enrichedError = enrichUnmountedNamespaceError(
					enrichToolNotFoundError(
						stripUpstreamCodeFailurePrefix(rawError),
						getAllCallables,
					),
					knownAggregateNamespaces,
					mountedNamespaces,
					serverCtx.requestedCodeModeNamespaces,
				);
				emitExecTelemetry(false, enrichedError);
				return attachCodeModeReadObservations(
					{
						content: [
							{
								type: "text" as const,
								text: `Execution error: ${enrichedError}`,
							},
						],
						isError: true,
						structuredContent: {
							executionId,
							error: enrichedError,
						},
						...failureMetadata(),
					},
					executionRefs.readObservations,
					executionRefs.collectionReads,
				);
			}
		},
	);

	writeCodeModeLog(() =>
		console.log(
			`[MCP] Code Mode enabled: 1 code tool wrapping ${appToolCount} app tools plus ${UI_TOOL_COUNT} ui tools across ${namespaceCount} namespaces`,
		),
	);

	return true;
}
