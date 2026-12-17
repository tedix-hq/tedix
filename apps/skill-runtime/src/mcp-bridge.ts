/**
 * The host side of `env.MCP.<namespace>.<method>(args)` in a loaded skill.
 * The bridge checks the skill's capability manifest and forwards tool calls
 * to apps/mcp via service binding under the tedi's identity. The tenant gets
 * only a loopback RPC stub; trusted routing and credentials stay on the host.
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import { buildRuntimeRunId } from "@tedix/api-contract/utils/runtime-identity";
import {
	SkillWorkflowTediTaskSigningPayloadSchema,
	WORKFLOW_TEDI_TASK_SIGNATURE_CONTEXT,
	type SkillWorkflowTediTaskReference,
} from "@tedix/api-contract/schemas/skill-move-schemas";
import { deriveHkdfHmacKey, hmacSha256 } from "@tedix/worker-kit/crypto";
import {
	type CapabilityManifest,
	isMethodAllowed,
} from "@tedix/api-contract/utils/skill-manifest";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	McpConnectionRequiredError,
	type ConnectionRecovery,
	readConnectionRecovery,
} from "@tedix/mcp-shared/tool-result";
import { logSkillRuntimeWarning } from "./control-log";
import {
	CapabilityNotDeclaredError,
	McpCodeModeMethodNotFoundError,
	McpToolLostMidRunError,
	explainCodeModeNamespaceMiss,
	isCodeModeNamespaceMiss,
	isMethodNotFoundError,
	isToolNotFoundError,
} from "./mcp-bridge-errors";
import {
	readCodeModeRoute,
	reachedEarlierInRun,
	rememberCodeModeRoute,
	rememberReachedTool,
} from "./mcp-bridge-run-state";
import {
	createMcpBridgeTransport,
	type McpToolCallParams,
} from "./mcp-bridge-transport";
import {
	AGGREGATE_NAMESPACES,
	codeModeAppNamespaces,
	getMappedMcpSlug,
	injectWorkflowWorkItemMeta,
	injectWorkflowToolIdentity,
	needsAggregateCredentialRecovery,
	requiresAggregateCodeMode,
	recordedTediTask,
	resolveMcpTarget,
	selectMcpToolNameFromList,
} from "./mcp-bridge-utils";
import {
	buildWorkflowMcpCallIdentity,
	scopedWorkflowTediClientKey,
	isWorkflowMcpCallContext,
	type WorkflowMcpCallContext,
} from "./workflow-identity";

// Keep the bridge's existing public errors available to callers.
export {
	CapabilityNotDeclaredError,
	McpNamespaceUnavailableError,
	McpToolLostMidRunError,
	McpUpstreamError,
	McpUpstreamTimeoutError,
	explainCodeModeNamespaceMiss,
} from "./mcp-bridge-errors";

// Stored workflow revisions can still declare names from before 1b6356a8.
const RETIRED_TEDI_TOOL_NAMES = new Map([
	["artifact_list_files", "list_artifact_files"],
	["artifact_read_file", "read_artifact_file"],
	["artifact_write_file", "write_artifact_file"],
	["conversation_get", "get_conversation"],
	["conversations_list", "list_conversations"],
	["cron", "manage_cron_jobs"],
	["email_send", "send_tedi_email"],
	["exec", "run_computer_command"],
	["grep", "search_computer_files"],
	["harness_compare", "compare_harness_versions"],
	["harness_eval_runs", "list_harness_eval_runs"],
	["harness_promote", "promote_harness_version"],
	["harness_trace_bundle", "list_harness_trace_bundles"],
	["harness_versions", "list_harness_versions"],
	["ls", "list_computer_directory"],
	["memory_graph_query", "query_memory_graph"],
	["memory_health", "get_memory_health"],
	["memory_search", "search_memory"],
	["messages_read", "read_messages"],
	["payments_list_accounts", "list_payment_accounts"],
	["payments_list_reservations", "list_payment_reservations"],
	["repo_commit", "commit_repo"],
	["repo_commit_drain", "drain_repo_commits"],
	["repo_commit_status", "get_repo_commit_status"],
	["repo_load", "load_repo_files"],
	["work_item_add_relation", "link_work_items"],
	["work_item_comment", "add_work_item_comment"],
	["work_item_create", "create_org_work_item"],
	["work_item_get", "get_work_items_by_id"],
	["work_items_list", "list_work_items"],
]);

/** Props attached to a tenant-specific {@link McpBridge} stub. */
export interface McpBridgeProps {
	manifest: CapabilityManifest;
	tediId: string;
	/** Owning organization's Code Mode aggregate app slug. */
	aggregateMcpSlug: string;
	/** Owning tedi's configured namespace within that aggregate. */
	tediNamespace?: string | null;
	orgId: string;
	skillId: string;
	runId: string;
	executionEpoch: number;
	namespaceToSlug: Record<string, string>;
	mcpBaseHost: string;
	/**
	 * Service token / scope to authenticate against apps/mcp. This is the
	 * platform service token — apps/mcp checks `X-Service-Binding` and uses
	 * the supplied tediId/orgId to scope calls.
	 */
	serviceToken: string;
	/**
	 * Run-starter provenance from the admission row. Host-side
	 * props, so tenant workflow code can neither read nor forge it; the
	 * gateway turns "user:*" values into an operator-consent attestation on
	 * tedi-bound dispatches.
	 */
	startedBy?: string | null;
	/** Canonical Work Item admitted with the run; host-owned provenance. */
	workItemId?: string | null;
}

export interface McpCallRequest {
	namespace: string;
	method: string;
	args: unknown;
	/**
	 * Engine-owned step coordinates supplied by the dispatch shim. The bridge
	 * derives all public IDs from these fields and the trusted runId in props;
	 * tenant code never supplies an idempotency key directly.
	 */
	workflow: WorkflowMcpCallContext;
	sensitiveOutput?: boolean;
	receiptStepCount?: number;
	connectionBinding?: ConnectionRecovery;
}

export interface McpBridgeEnv {
	MCP_SERVICE: Fetcher;
}

/**
 * `WorkerEntrypoint` exposed to loaded skill workers as `__MCP_BRIDGE__`.
 * The dispatch shim turns it into the ergonomic `env.MCP` proxy and this
 * method is the only way to invoke MCP tools.
 */
export class McpBridge extends WorkerEntrypoint<McpBridgeEnv, McpBridgeProps> {
	/**
	 * Forward an MCP tool call. Validates against the capability manifest
	 * and proxies to apps/mcp via service binding.
	 */
	async call(request: McpCallRequest): Promise<unknown> {
		let tediTaskReference: SkillWorkflowTediTaskReference | undefined;
		try {
			return await callMcpTool(
				this.env,
				this.ctx.props,
				request,
				(reference) => {
					tediTaskReference = reference;
				},
			);
		} catch (error) {
			if (!tediTaskReference) throw error;
			// RPC does not preserve custom Error fields. Keep the accepted task
			// link as data, then let the shim restore the original failure behavior.
			return {
				__tedixMcpFailure: true,
				tediTaskReference,
				error: {
					message: error instanceof Error ? error.message : String(error),
				},
			};
		}
	}
}

/**
 * The one MCP call path. `McpBridge` exposes it to tenant workflows under the
 * skill's own capability manifest; the platform's {@link EvidenceBridge} reuses
 * it under a platform-owned manifest to fetch the page a citation points at.
 * Both go through the same capability gate, annotation assertion, idempotency
 * identity, and Code Mode recovery — there is no second, weaker way to call a
 * tool from this Worker.
 */
export async function callMcpTool(
	env: McpBridgeEnv,
	props: McpBridgeProps,
	request: McpCallRequest,
	onTaskReference?: (reference: SkillWorkflowTediTaskReference) => void,
): Promise<unknown> {
	try {
		let tediTaskReference: SkillWorkflowTediTaskReference | undefined;
		const value = await executeMcpTool(
			env,
			props,
			request,
			async (result, expectedRunId) => {
				if (request.namespace !== "tedi" || request.method !== "run_tedi_turn")
					return;
				const task = recordedTediTask(result, props.tediId);
				const carriesTask =
					isRecord(result) &&
					("task" in result || "taskId" in result || "run_id" in result);
				if (!task && !carriesTask) return;
				if (!task || !expectedRunId || task.runId !== expectedRunId)
					throw new Error(
						"WORKFLOW_TEDI_TASK_ORIGIN_MISMATCH: returned task does not belong to this workflow dispatch",
					);
				const identity = await buildWorkflowMcpCallIdentity({
					runId: props.runId,
					executionEpoch: props.executionEpoch,
					namespace: request.namespace,
					method: request.method,
					context: request.workflow,
				});
				const payload = SkillWorkflowTediTaskSigningPayloadSchema.parse({
					schemaVersion: 2,
					organizationId: props.orgId,
					workflowRunId: props.runId,
					executionEpoch: props.executionEpoch,
					stepId: identity.stepId,
					callId: identity.callId,
					stepName: request.workflow.stepName,
					stepCount: request.workflow.stepCount,
					receiptStepCount:
						request.receiptStepCount ?? request.workflow.stepCount,
					attempt: request.workflow.attempt,
					phase: request.workflow.phase,
					ordinal: request.workflow.ordinal,
					...task,
					tediId: props.tediId,
					sensitiveOutput: request.sensitiveOutput === true,
				});
				const signature = await hmacSha256(
					await deriveHkdfHmacKey(
						props.serviceToken,
						WORKFLOW_TEDI_TASK_SIGNATURE_CONTEXT,
					),
					JSON.stringify(payload),
				);
				tediTaskReference = {
					...payload,
					signature: Array.from(signature, (byte) =>
						byte.toString(16).padStart(2, "0"),
					).join(""),
				};
				onTaskReference?.(tediTaskReference);
			},
		);
		rememberReachedTool(props, `${request.namespace}.${request.method}`);
		return {
			__tedixMcpResult: true,
			value,
			...(tediTaskReference ? { tediTaskReference } : {}),
		};
	} catch (error) {
		if (error instanceof McpConnectionRequiredError) {
			// This tagged outcome crosses RPC as data; arbitrary Error properties
			// do not reliably survive the native Workflow/RPC error boundary.
			return { __tedixConnectionRequired: true, recovery: error.recovery };
		}
		throw error;
	}
}

async function executeMcpTool(
	env: McpBridgeEnv,
	props: McpBridgeProps,
	request: McpCallRequest,
	recordTask: (result: unknown, expectedRunId?: string) => Promise<void>,
): Promise<unknown> {
	const { namespace, method, args, workflow } = request;
	const connectionBinding = request.connectionBinding
		? readConnectionRecovery(request.connectionBinding)
		: null;
	if (request.connectionBinding && !connectionBinding)
		throw new Error(
			"MCP_CONNECTION_RECOVERY_INVALID: invalid connection binding",
		);
	if (!isWorkflowMcpCallContext(workflow)) {
		throw new Error(
			"WORKFLOW_CALL_CONTEXT_INVALID: env.MCP calls require a valid durable step context",
		);
	}

	if (!isMethodAllowed(props.manifest, namespace, method)) {
		throw new CapabilityNotDeclaredError(namespace, method);
	}

	const upstreamMethod =
		namespace === "tedi"
			? (RETIRED_TEDI_TOOL_NAMES.get(method) ?? method)
			: method;

	// Resolve the upstream MCP server slug + wire tool name. Per-app namespaces
	// map to a `<slug>.<host>` subdomain with the bare tool name; the kernel/home
	// surface routes to the org-wide aggregate server with a prefixed name
	// (ask) instead of a nonexistent `home.<host>` subdomain. The
	// tools/list retry below still recovers prefixed names for aggregate apps.
	const { slug: resolvedSlug, toolName } = resolveMcpTarget(
		namespace,
		upstreamMethod,
		props.namespaceToSlug,
		props.aggregateMcpSlug,
		props.tediNamespace,
	);
	const identity = await buildWorkflowMcpCallIdentity({
		runId: props.runId,
		executionEpoch: props.executionEpoch,
		namespace,
		method,
		context: workflow,
	});
	let clientRequestId =
		method === "run_tedi_turn" && isRecord(args)
			? typeof args.client_request_id === "string" &&
				args.client_request_id.trim()
				? args.client_request_id
				: identity.idempotencyKey
			: undefined;
	if (namespace === "tedi" && clientRequestId)
		clientRequestId = await scopedWorkflowTediClientKey({
			organizationId: props.orgId,
			runId: props.runId,
			executionEpoch: props.executionEpoch,
			tediId: props.tediId,
			clientKey: clientRequestId,
			secret: props.serviceToken,
		});
	const expectedTediRunId =
		namespace === "tedi" && clientRequestId
			? buildRuntimeRunId({
					tediId: props.tediId,
					turnKey: clientRequestId,
					surface: "mcp",
				})
			: undefined;
	const authoritativeArgs = injectWorkflowToolIdentity(
		namespace,
		method,
		method === "run_tedi_turn" && isRecord(args)
			? {
					...args,
					client_request_id: clientRequestId,
				}
			: args,
		props.tediId,
	);

	// Carry the workflow's expectedAnnotations assertion into the gateway
	// via params._meta. apps/mcp fails closed with ANNOTATION_VIOLATION
	// when the invoked tool's annotations contradict the assertion.
	const params: McpToolCallParams = {
		name: toolName,
		arguments: authoritativeArgs,
	};
	params._meta = injectWorkflowWorkItemMeta(
		{
			"com.tedix/idempotencyKey": identity.idempotencyKey,
			"com.tedix/workflowStep": {
				runId: props.runId,
				executionEpoch: props.executionEpoch,
				stepId: identity.stepId,
				stepName: workflow.stepName,
				stepCount: workflow.stepCount,
				stepType: workflow.stepType,
				attempt: workflow.attempt,
				phase: workflow.phase,
				callOrdinal: workflow.ordinal,
				callId: identity.callId,
			},
		},
		props.workItemId,
	);
	if (connectionBinding)
		params._meta = {
			...params._meta,
			"tedix/expectedConnection": connectionBinding,
		};
	const expected = props.manifest.expectedAnnotations;
	if (
		expected &&
		(expected.destructive === false || expected.readOnly === true)
	) {
		params._meta = {
			...params._meta,
			"com.tedix/expectedAnnotations": {
				destructive: expected.destructive ?? false,
				readOnly: expected.readOnly ?? false,
			},
		};
	}
	const headers = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		"X-Service-Binding": "true",
		"X-Tedix-Tedi-Id": props.tediId,
		// Every admitted tedi profile carries this connected-provider scope. The
		// trusted bridge supplies only this grant, not tenant-authored scopes.
		"X-Tedix-Tedi-Scopes": "connections.execute",
		"X-Tedix-Org-Id": props.orgId,
		"X-Tedix-Skill-Run-Id": props.runId,
		"X-Tedix-Skill-Id": props.skillId,
		...(props.startedBy ? { "X-Tedix-Run-Created-By": props.startedBy } : {}),
		...(props.workItemId ? { "X-Tedix-Work-Item-Id": props.workItemId } : {}),
		"X-Tedix-Workflow-Step-Id": identity.stepId,
		"X-Tedix-Workflow-Step-Name": encodeURIComponent(workflow.stepName),
		"X-Tedix-Workflow-Step-Count": String(workflow.stepCount),
		"X-Tedix-Workflow-Step-Attempt": String(workflow.attempt),
		"X-Tedix-Workflow-Execution-Epoch": String(props.executionEpoch),
		"X-Tedix-Workflow-Call-Id": identity.callId,
		"Idempotency-Key": identity.idempotencyKey,
		"X-Idempotency-Key": identity.idempotencyKey,
		Authorization: `Bearer ${props.serviceToken}`,
	};

	const { invokeTool, invokeViaCodeMode, loadToolsList } =
		createMcpBridgeTransport({
			env,
			props,
			namespace,
			method,
			upstreamMethod,
			resolvedSlug,
			params,
			headers,
			expectedTediRunId,
			recordTask,
		});

	// Code Mode as a recovery for a failed direct call: keep the direct
	// failure's cause when the aggregate has no binding for the namespace.
	const recoverViaCodeMode = async (
		directFailure: "method_not_found" | "connection_missing",
		directError?: unknown,
	) => {
		const codeModeNamespace =
			namespace === "tedi" ? (props.tediNamespace ?? namespace) : namespace;
		const mappedSlug = getMappedMcpSlug(props.namespaceToSlug, namespace);
		try {
			// A mapped app may itself be a Code Mode wrapper whose `code` endpoint
			// serves the call under the install's own namespace (`github-tedix`
			// serves `github.*`, so a skill declaring the slug alias
			// `github_tedix` reaches it as `github`). Try that surface before the
			// org gateway, which may not mount the alias the skill declared.
			if (resolvedSlug !== props.aggregateMcpSlug) {
				const candidates = codeModeAppNamespaces(codeModeNamespace, mappedSlug);
				for (const candidate of candidates) {
					try {
						const result = await invokeViaCodeMode(resolvedSlug, candidate);
						// Only the aggregate applies the host/proxy connection
						// overlay for a structured credential miss.
						if (!needsAggregateCredentialRecovery(result)) {
							if (directFailure === "method_not_found")
								rememberCodeModeRoute(props, namespace, {
									slug: resolvedSlug,
									namespace: candidate,
								});
							return result;
						}
						break;
					} catch (error) {
						// An absent code method means this app runs no Code Mode
						// at all — no candidate can succeed here. A wrapper that
						// lacks a candidate namespace (the one-call snippet fails
						// on its first identifier) proves no tenant code
						// executed; try the next candidate. Any other failure
						// ran real code and is not replayed.
						if (error instanceof McpCodeModeMethodNotFoundError) break;
						if (
							!candidates.some((name) => isCodeModeNamespaceMiss(error, name))
						)
							throw error;
					}
				}
			}
			const result = await invokeViaCodeMode();
			if (
				directFailure === "method_not_found" &&
				!needsAggregateCredentialRecovery(result)
			)
				rememberCodeModeRoute(props, namespace, {
					slug: props.aggregateMcpSlug,
				});
			return result;
		} catch (recoveryError) {
			if (
				directFailure === "method_not_found" &&
				isCodeModeNamespaceMiss(recoveryError, codeModeNamespace) &&
				reachedEarlierInRun(props, `${namespace}.${method}`)
			)
				throw new McpToolLostMidRunError(
					`env.MCP.${namespace}.${method}`,
					directError,
				);
			throw explainCodeModeNamespaceMiss(recoveryError, {
				namespace,
				codeModeNamespace,
				method,
				mappedSlug,
				aggregateMcpSlug: props.aggregateMcpSlug,
				directFailure,
			});
		}
	};

	const route = readCodeModeRoute(props, namespace);
	if (route) {
		const result = await invokeViaCodeMode(route.slug, route.namespace);
		if (
			route.slug !== props.aggregateMcpSlug &&
			needsAggregateCredentialRecovery(result)
		)
			return await invokeViaCodeMode();
		return result;
	}

	try {
		// Aggregate-tedi tools are virtual Code Mode providers, not first-class
		// direct tools. Go straight through the configured role namespace (for
		// example `cto.list_work_items`) instead of attempting the unreliable
		// `cto__list_work_items` direct surface first.
		if (requiresAggregateCodeMode(namespace)) {
			return await invokeViaCodeMode();
		}
		const directResult = await invokeTool(toolName);
		if (
			!AGGREGATE_NAMESPACES.has(namespace) &&
			needsAggregateCredentialRecovery(directResult)
		) {
			return await recoverViaCodeMode("connection_missing");
		}
		return directResult;
	} catch (error) {
		// Recovery 1: a bare-name "tool not found" may be exposed under a
		// prefixed aggregate name — recover it via tools/list. A mapped wrapper
		// app (e.g. `planetscale-<tenant>` aggregating `planetscale`) registers
		// only `<prefix>__<tool>` names; a programmatic bare call materializes
		// no tool there, so apps/mcp has no tools/call handler and answers
		// -32601 instead of "tool not found". Resolve that case the same way
		// before the Code Mode fallback below, which cannot see the wrapper's
		// own namespace on the org aggregate ("<namespace> is not defined").
		const mappedAppMissingMethod =
			isMethodNotFoundError(error) &&
			!AGGREGATE_NAMESPACES.has(namespace) &&
			Boolean(getMappedMcpSlug(props.namespaceToSlug, namespace));
		if (isToolNotFoundError(error, toolName) || mappedAppMissingMethod) {
			let resolvedToolName: string | null = null;
			try {
				const tools = await loadToolsList();
				if (tools) {
					resolvedToolName = selectMcpToolNameFromList(toolName, { tools });
				}
			} catch (listError) {
				logSkillRuntimeWarning("mcp_bridge.tool_list_fallback_failed", {
					caught: listError,
				});
			}
			if (resolvedToolName && resolvedToolName !== toolName) {
				return await invokeTool(resolvedToolName);
			}
		}

		// Recovery 2: JSON-RPC -32601 "method not found" → the target app is
		// code-mode; route the call through Code Mode. Skip aggregate namespaces
		// (home/kernel), where -32601 is a genuine error.
		if (isMethodNotFoundError(error) && !AGGREGATE_NAMESPACES.has(namespace)) {
			return await recoverViaCodeMode("method_not_found", error);
		}

		throw error;
	}
}
