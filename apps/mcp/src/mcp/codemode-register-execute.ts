import {
	type McpServer,
	type ServerContext as McpCtx,
} from "@modelcontextprotocol/server";
import { type ServerContext } from "./server-context";
import { CODE_MODE_TOOL_ANNOTATIONS } from "@tedix/mcp-shared/codemode";
import {
	type CodeModeExecutionRefs,
	buildProviders,
} from "./codemode-execution";
import { withLegacyNamespaceAliases } from "./codemode-namespace-aliases";
import type { buildLazyNamespaceGroups } from "./codemode-namespace-groups";
import {
	type codeModeCatalogSize,
	createCodeModeExecutionTelemetry,
} from "./codemode-telemetry";
import { boundCodeModeLogs } from "@tedix/tedi-codemode-core/bounded-result";
import {
	codeModeResultOwner,
	createCodeModeResultStore,
} from "./codemode-result-store";
import { type ResolvedProvider } from "@cloudflare/codemode";
import { catalogToolCallables } from "./codemode-catalog-authorization";
import { CREDENTIAL_MISSING_META_KEY } from "@tedix/mcp-shared/tool-result";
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
	attachCodeModeReadObservations,
	buildPaymentExtra,
	findPaymentRequiredMeta,
	stripUpstreamCodeFailurePrefix,
	serializeCodeModeResult,
	shapeCodeModeResultWithHandle,
	type resolveCodeModeResultBudget,
	codeModeResultMeta,
	codeModeReadObservationMeta,
	codeModeCollectionReadMeta,
	CODE_MODE_RECEIPT_META_KEY,
	CONNECTED_CREDENTIAL_META_KEY,
} from "./codemode-results";
import {
	resolveCodeModeOwnerHostSession,
	OwnerHostSessionError,
} from "./owner-host-session";
import {
	buildPaymentRequiredResult,
	X402_PAYMENT_RESPONSE_META_KEY,
} from "@tedix/mcp-shared/payment";
import {
	enrichUnmountedNamespaceError,
	enrichToolNotFoundError,
} from "./codemode-tool-not-found";
import {
	structuredResultIdentity,
	structuredUiResultProjection,
} from "@tedix/mcp-shared/result-identity";
import { buildCodeModeExecutionReceipt } from "@tedix/api-contract/schemas/execution-evidence";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	READ_OBSERVATION_META_KEY,
	READ_OBSERVATIONS_META_KEY,
	READ_COLLECTION_META_KEY,
	READ_COLLECTIONS_META_KEY,
} from "@tedix/mcp-shared/read-observation-receipt";
import {
	resolveLazyCatalogProvider,
	type describeCodeModeTools,
} from "./codemode-register-discovery";
import type { AppTool } from "./server-context";
import { runRegisteredCodeMode } from "./codemode-register-dispatch";
import { codeModeFailureResults } from "./codemode-register-failures";
import { resolveCodeModeRuntimeUiProviders } from "./codemode-register-runtime-ui";

export function registerCodeModeExecute(
	server: McpServer,
	serverCtx: ServerContext,
	{
		discovery,
		mcpConfig,
		loader,
		timeout,
		modules,
		resultTruncationOptions,
		namespaceOverrides,
		platformOwners,
		collisionKeys,
		catalogSize,
		takeExecution,
		enrichDiscovery,
		roleDiscoveryTools,
	}: {
		discovery: ReturnType<typeof describeCodeModeTools>;
		mcpConfig: Record<string, unknown> | undefined;
		loader: WorkerLoader;
		timeout: number;
		modules: Record<string, string> | undefined;
		resultTruncationOptions: ReturnType<typeof resolveCodeModeResultBudget>;
		namespaceOverrides: Record<string, string> | undefined;
		platformOwners: ReadonlyMap<string, string>;
		collisionKeys: ReadonlySet<string>;
		catalogSize: ReturnType<typeof codeModeCatalogSize> | undefined;
		takeExecution: () => {
			refs: CodeModeExecutionRefs;
			groups: ReturnType<typeof buildLazyNamespaceGroups>;
		};
		enrichDiscovery: (() => Promise<void>) | undefined;
		roleDiscoveryTools?: readonly AppTool[];
	},
) {
	const {
		description,
		exposedToolCount,
		namespaceCount,
		moduleNames,
		knownAggregateNamespaces,
		mountedNamespaces,
	} = discovery;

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
			const { refs: executionRefs, groups } = takeExecution();
			executionRefs.signal = signal;
			const execStart = Date.now();
			const executionId = crypto.randomUUID();
			const waitUntil = serverCtx.ctx.waitUntil.bind(serverCtx.ctx);
			const organizationId = serverCtx.app.organizationId;

			const emitExecTelemetry = createCodeModeExecutionTelemetry({
				serverCtx,
				organizationId,
				executionRefs,
				executionId,
				execStart,
				waitUntil,
				executionMode: invocation ? "structured" : "javascript",
				code,
				catalogSize,
				exposedToolCount,
				namespaceCount,
			});

			const {
				authorizationFailure,
				compactReceiptMeta,
				failureMetadata,
				secretEgressFailure,
			} = codeModeFailureResults(serverCtx, executionRefs, executionId);

			const resolvedCatalog = resolveLazyCatalogProvider(
				serverCtx,
				namespaceOverrides,
				executionRefs,
				collisionKeys,
				enrichDiscovery,
				roleDiscoveryTools,
			);
			const runtimeUiProviders = resolveCodeModeRuntimeUiProviders({
				serverCtx,
				executionRefs,
				groups,
				namespaceOverrides,
				organizationId,
				moduleNames,
				namespaceCount,
				exposedToolCount,
			});

			const builtins = [resolvedCatalog, ...runtimeUiProviders];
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
				const result = await runRegisteredCodeMode({
					serverCtx,
					executionRefs,
					executionId,
					organizationId,
					code,
					invocation,
					builtins,
					builtinNames,
					getExecutionProviders,
					loader,
					timeout,
					modules,
					namespaceOverrides,
					platformOwners,
				});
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
}
