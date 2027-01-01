import {
	type CallToolResult,
	type McpServer,
	type ServerContext as McpCtx,
} from "@modelcontextprotocol/server";
import { APPLIED_HIGH_RISK_WRITE } from "@tedix/api-contract/utils/codemode-execution-receipt";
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
import { type ResolvedProvider } from "@cloudflare/codemode";
import { catalogToolCallables } from "./codemode-catalog-authorization";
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
	type resolveCodeModeResultBudget,
} from "./codemode-results";
import {
	resolveCodeModeOwnerHostSession,
	OwnerHostSessionError,
} from "./owner-host-session";
import { buildPaymentRequiredResult } from "@tedix/mcp-shared/payment";
import {
	enrichUnmountedNamespaceError,
	enrichToolNotFoundError,
} from "./codemode-tool-not-found";
import {
	resolveLazyCatalogProvider,
	type describeCodeModeTools,
} from "./codemode-register-discovery";
import type { AppTool } from "./server-context";
import { runRegisteredCodeMode } from "./codemode-register-dispatch";
import { codeModeFailureResults } from "./codemode-register-failures";
import { buildRegisteredCodeModeResult } from "./codemode-register-result";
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

			const { authorizationFailure, executionFailure, secretEgressFailure } =
				codeModeFailureResults(serverCtx, executionRefs, executionId);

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
			const reportExecutionFailure = (message: string) => {
				const enrichedError = enrichUnmountedNamespaceError(
					enrichToolNotFoundError(
						stripUpstreamCodeFailurePrefix(message),
						getAllCallables,
					),
					knownAggregateNamespaces,
					mountedNamespaces,
					serverCtx.requestedCodeModeNamespaces,
				);
				emitExecTelemetry(false, enrichedError);
				return executionFailure(enrichedError);
			};

			const execute = async (): Promise<CallToolResult> => {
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
						emitExecTelemetry(
							false,
							executionRefs.authorizationDenial!.message,
						);
						return scopeFailure;
					}
					const secretFailure = secretEgressFailure();
					if (secretFailure) {
						emitExecTelemetry(false, executionRefs.secretEgressError!.message);
						return secretFailure;
					}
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

					// The SDK returns sandbox errors in `error` instead of throwing.
					if (result.error) return reportExecutionFailure(result.error);
					return await buildRegisteredCodeModeResult({
						serverCtx,
						executionRefs,
						executionId,
						result,
						resultTruncationOptions,
						emitExecTelemetry,
					});
				} catch (error) {
					if (executionRefs.approvalResult) return executionRefs.approvalResult;
					const scopeFailure = authorizationFailure();
					if (scopeFailure) {
						emitExecTelemetry(
							false,
							executionRefs.authorizationDenial!.message,
						);
						return scopeFailure;
					}
					const secretFailure = secretEgressFailure();
					if (secretFailure) {
						emitExecTelemetry(false, executionRefs.secretEgressError!.message);
						return secretFailure;
					}
					return reportExecutionFailure(
						error instanceof Error ? error.message : String(error),
					);
				}
			};
			const result = await execute();
			return {
				...result,
				_meta: {
					...result._meta,
					[APPLIED_HIGH_RISK_WRITE]:
						executionRefs.appliedHighRiskWrite === true,
				},
			};
		},
	);
}
