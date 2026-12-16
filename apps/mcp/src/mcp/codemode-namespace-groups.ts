import { resolveToolTrustLabel } from "@tedix/mcp-shared/content-sanitize";
import { isDiscoveryShardTool } from "../aggregate-discovery-shards";
import { withFieldSelectionSchema } from "@tedix/api-contract/utils/tool-field-selection-schema";
import { withConnectorAccountSchema } from "./connector-account";
import { resolveHumanPolicyReplay } from "./tenant-human-replay";
import {
	resolveNativePolicyCandidate,
	tenantMachinePolicyFallbackBlocked,
} from "./tenant-native-candidate";
import {
	resolveTenantProfileCandidate,
	tenantProfileCandidateIsBounded,
} from "./tenant-profile-candidate";
import {
	type CatalogToolAnnotations,
	codeModeCollisionOwners,
	projectedToolIdentity,
} from "./codemode-catalog-entries";
import {
	CodeModeAuthorizationError,
	assertCodeModeInnerToolAuthorized,
} from "./codemode-auth";
import { type CallToolResult } from "@modelcontextprotocol/server";
import { buildIdenticalCallKey } from "@tedix/tedi-codemode-core/failure-budget";
import {
	withCompletionEvidence,
	buildCompletionEvidence,
} from "@tedix/api-contract/schemas/execution-evidence";
import {
	type ActionReceipt,
	ACTION_RECEIPT_META_KEY,
} from "@tedix/api-contract/utils/action-receipt";
import { recordFrom } from "./codemode-ui-normalize";
import { type ServerContext, type AppTool } from "./server-context";
import { codeModeAnalyticsSessionId } from "./caller-identity";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getJsonSize } from "./utils/analytics";
import { admitGatewayCall, recordGatewayRefusal } from "./gateway-adapters";
import { resolveWireAnnotations } from "./tool-registration-policy";
import { type NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import {
	mergedPlatformNamespace,
	platformRouterRoot,
} from "@tedix/api-contract/utils/platform-namespaces";
import { hasNoFundsRestriction, isNoFundsToolDenied } from "./no-funds-policy";
import {
	CONNECT_PAYMENT_DENIED,
	isNonPayingConnection,
	hasPaymentProof,
} from "./connect-payment-policy";
import {
	parseAdapterScope,
	type ResultStrategy,
} from "@tedix/api-contract/schemas/tool-adapter-config";
import { callToolResultText } from "./governance";
import { isApprovedReplayCall } from "./owner-tool-approval";
import { withDestructiveApprovalSchema } from "./destructive-approval-schema";
import { isModernMcpRequest } from "@tedix/mcp-shared/protocol";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { hashArguments } from "@tedix/agent-governance/hash";
import { INPUT_REQUIRED_META_KEY } from "./mrtr";
import { checkToolPayment, attachPaymentResponseMeta } from "./payments";
import { settleToolPayment } from "./payments-settlement";
import { retiredAliasOf } from "./retired-tool-aliases";
import { executeTool } from "./tool-execution";
import { preflightSecretEgress } from "./tool-execution-preflight";
import type { ToolGatewayRouteState } from "./tool-gateway";
import { collectReturnedOpaqueValues } from "./utils/secret-egress-scan";
import {
	CONNECTED_CREDENTIAL_META_KEY,
	collectCodeModeCollectionRead,
	collectCodeModeReadObservation,
	attachCodeModeWidgetMetadata,
} from "./codemode-results";
import {
	CREDENTIAL_MISSING_META_KEY,
	unwrapCallToolResult,
} from "@tedix/mcp-shared/tool-result";
import { type JsonSchemaToolDescriptors } from "@cloudflare/codemode";
import {
	lazyRecord,
	runSerializedSideEffect,
	CODEMODE_INNER_PAYLOAD_BUDGET_CHARS,
	CodeModePayloadBudgetError,
	type CodeModeExecutionRefs,
} from "./codemode-execution";
import {
	codeModeTailContext,
	writeCodeModeLog,
	writeCodeModeAnalytics,
	emitCodeModeAuthorizationDenied,
} from "./codemode-telemetry";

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

/**
 * Add the platform alias namespaces from `platformCallableOwners` to `groups`.
 * An alias forwards its arguments unchanged to the owner's binding; a mounted
 * tool of the same name wins. Returns the namespaces that exist only as
 * aliases.
 */
export function addPlatformAliasGroups(
	groups: Map<string, NamespaceGroup>,
	owners: ReadonlyMap<string, string>,
): Set<string> {
	const byNamespace = new Map<string, Map<string, string>>();
	for (const [callable, ownerKey] of owners) {
		const dot = callable.indexOf(".");
		const namespace = callable.slice(0, dot);
		if (!byNamespace.has(namespace)) byNamespace.set(namespace, new Map());
		byNamespace.get(namespace)!.set(callable.slice(dot + 1), ownerKey);
	}
	const aliasOnly = new Set<string>();
	for (const [namespace, aliases] of byNamespace) {
		const mounted = groups.get(namespace);
		if (!mounted) aliasOnly.add(namespace);
		const names = new Set([
			...Object.keys(mounted?.fns ?? {}),
			...aliases.keys(),
		]);
		groups.set(namespace, {
			get schemas() {
				return mounted?.schemas ?? {};
			},
			fns: lazyRecord([...names], (name) => {
				if (mounted && Object.hasOwn(mounted.fns, name))
					return mounted.fns[name]!;
				const ownerKey = aliases.get(name)!;
				const dot = ownerKey.indexOf(".");
				return groups.get(ownerKey.slice(0, dot))!.fns[
					ownerKey.slice(dot + 1)
				]!;
			}),
		});
	}
	return aliasOnly;
}

/**
 * Retired platform namespaces (`tedi`, `agent`, `org`, …) stay callable for
 * installed CLIs and stored skills. Each alias exposes only the tools that
 * namespace owned before it merged into a product noun, and routes to the same
 * function, so authorization, approvals and receipts use the current name.
 * Aliases never reach discovery, type text or namespace counts.
 */
export function withLegacyNamespaceAliases(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	collisionKeys: ReadonlySet<string>,
	groups: Map<string, NamespaceGroup>,
): Map<string, NamespaceGroup> {
	const aliased = new Map<string, Map<string, [string, string]>>();
	for (const [toolId, tool] of serverCtx.loadedTools) {
		const root = platformRouterRoot(tool);
		if (root === undefined || groups.has(root)) continue;
		const { namespace, safeName, ownerKey } = projectedToolIdentity(
			toolId,
			tool,
			namespaceOverrides,
		);
		if (root === namespace || collisionKeys.has(ownerKey)) continue;
		if (mergedPlatformNamespace(root) !== namespace) continue;
		let names = aliased.get(root);
		if (!names) aliased.set(root, (names = new Map()));
		names.set(safeName, [namespace, safeName]);
	}
	if (aliased.size === 0) return groups;
	const withAliases = new Map(groups);
	for (const [root, names] of aliased)
		withAliases.set(root, {
			schemas: {},
			fns: lazyRecord(
				[...names.keys()],
				(name) => groups.get(names.get(name)![0])!.fns[names.get(name)![1]]!,
			),
		});
	return withAliases;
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

function toolInputSchema(tool: AppTool) {
	return withFieldSelectionSchema(
		withConnectorAccountSchema(
			tool,
			withDestructiveApprovalSchema(tool, resolveWireAnnotations(tool)),
		),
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
			executionRefs.signal?.throwIfAborted();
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
			if (
				isRecord(args) &&
				isRecord(args.args) &&
				!Object.hasOwn(toolInputSchema(tool).properties ?? {}, "args")
			) {
				throw new Error(
					`${ns}.${safeName}: pass inputs at the top level, not under args. Call ${ns}.${safeName}({ ...inputs }) instead of ${ns}.${safeName}({ args: { ...inputs } }).`,
				);
			}
			const retryKey = buildIdenticalCallKey(ownerKey, args);
			let actionReceipt: ActionReceipt | undefined;
			let admitted = false;
			const declaredAnnotations = resolveWireAnnotations(tool);
			const readOnly =
				declaredAnnotations?.readOnlyHint === true &&
				declaredAnnotations.destructiveHint !== true;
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
						signal: executionRefs.signal,
						adapterScope,
						resultStrategy,
						executionId: executionRefs.executionId,
						// Inner calls return durable handles as data for the caller to poll.
						clientSupportsTasks: true,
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
					const credential = recordFrom(
						result._meta?.[CONNECTED_CREDENTIAL_META_KEY],
					);
					if (credential) {
						(executionRefs.credentialReceipts ??= []).push({
							call: innerCallOrdinal,
							credential,
						});
					}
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
				// Queued writes must see the preceding call's verdict before dispatch.
				const retryState = executionRefs.failureBudget.state(retryKey);
				if (retryState.blocked) {
					await refuse(args, "budget", "identical_call_blocked");
					throw new Error(
						"Identical call blocked after failure. Stop retrying and check the original error.",
					);
				}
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
						...(readOnly ? { readOnly: true as const } : {}),
						...(actionReceipt ? { actionReceipt } : {}),
						...(resultError ? { error: resultError.slice(0, 300) } : {}),
					});
					if (readOnly) return resultRecord ?? { value: result };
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
						...(readOnly ? { readOnly: true as const } : {}),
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
		// Retired aliases stay callable but never appear in generated types.
		Object.defineProperty(group.schemas, safeName, {
			enumerable: retiredAliasOf(tool) === undefined,
			get: () => {
				const schema = toolInputSchema(tool);
				type InputSchema = JsonSchemaToolDescriptors[string]["inputSchema"];
				return {
					description: tool.description ?? toolId,
					inputSchema: {
						type: "object" as const,
						properties: (schema.properties ?? {}) as InputSchema["properties"],
						// Properties may $ref shared definitions, e.g. recursive JSON params.
						...(isRecord(schema.$defs)
							? { $defs: schema.$defs as InputSchema["$defs"] }
							: {}),
						...(isRecord(schema.definitions)
							? {
									definitions: schema.definitions as InputSchema["definitions"],
								}
							: {}),
					},
				};
			},
		});
	}

	return groups;
}
