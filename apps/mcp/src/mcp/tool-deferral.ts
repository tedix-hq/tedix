import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { ToolExecutionContext } from "./handler-types";
import type { resolveToolTrustLabel } from "@tedix/mcp-shared/content-sanitize";
import type { AppTool, ServerContext } from "./server-context";
import {
	startGenericTask,
	type GenericTasksWorkflowBinding,
} from "./generic-task-handoff";

import { createMcpLogger } from "../log";

const log = createMcpLogger("mcp.tool_execution");

export function deferToolIfEligible(
	agent: ServerContext,
	tool: AppTool,
	toolConfig: ToolConfig,
	args: Record<string, unknown>,
	trustLabel: ReturnType<typeof resolveToolTrustLabel>,
	executionId?: string,
	clientSupportsTasks?: boolean,
	expectedPolicyCredential?: SelectedConnectionCredential,
	expectedPolicyProbe?: ToolExecutionContext<ToolConfig>["expectedPolicyProbe"],
	expectedNativePolicyRevalidate?: () => Promise<boolean>,
) {
	// ── Capability-gated generic async task (io.modelcontextprotocol/tasks) ──
	// A tool config can opt into out-of-band execution with `_asyncTask: true`.
	// When the caller also opted into the Tasks extension, create an mcp_tasks
	// row, kick the GenericTasksWorkflow, and return a protocol-native task
	// envelope (the resultTransform in index.ts rewrites the `tedix/genericTask`
	// _meta marker into McpCreateTaskResult). Without client opt-in, fall through
	// to synchronous execution (unchanged). Code Mode inner calls (executionId
	// set) always run synchronously — the gate only applies to top-level calls.
	if (
		toolConfig.transport === "catalog" &&
		(toolConfig as unknown as Record<string, unknown>)._asyncTask === true
	) {
		throw new Error("Catalog transport cannot run as an async task");
	}
	const asyncTaskRequested =
		(toolConfig as unknown as Record<string, unknown>)._asyncTask === true &&
		// The generic task workflow replays a service identity later and cannot
		// recheck this human's Descope consent at execution time.
		!agent.callerIdentity?.verifiedMultiOrgOrganizations;
	const genericTaskOrgId =
		agent.callerIdentity?.organizationId ?? agent.app?.organizationId;
	// ── [security] Block destructive _asyncTask deferral ──
	// A destructive tool deferred out-of-band would run later under replayed (and
	// possibly since-revoked) authority with no live confirmation channel. Refuse
	// deferral for `annotations.destructiveHint === true` so destructive tools run
	// synchronously under live authority, unless a per-tool config opt-in
	// (`allowDestructiveAsync === true`) explicitly accepts the risk.
	// The declared capability counts here too. A tool declared destructive with
	// no upstream annotations was deferrable — it would run asynchronously under
	// replayed, possibly-since-revoked authority with no live confirmation
	// channel, which is exactly the risk this block exists to refuse. The
	// declaration is the authority on what a tool does; `annotations` is just
	// one way it can be expressed.
	const destructiveAsyncBlocked =
		(tool.writeCapability === "destructive" ||
			tool.annotations?.destructiveHint === true) &&
		(toolConfig as unknown as Record<string, unknown>).allowDestructiveAsync !==
			true;
	// ── [correctness] Block _asyncTask for transports/auth the Workflow can't replay ──
	// GenericTasksWorkflow snapshots only the rpc/rest dispatch config (transport,
	// endpoint, method, responsePath) and runs under the service-binding identity.
	// So two opt-in combinations would silently fail if deferred:
	//   • transport "external"/"mcp" — the Workflow has no ServerContext to inject
	//     the outbound credential, so the dispatch returns method-not-found.
	//   • `_forwardCallerAuth: true` — the tool needs the live caller's user/oauth
	//     authority (e.g. send-as-user); the Workflow cannot replay it, so the
	//     dispatch loses the speaker and fails closed (401) or acts as the wrong
	//     principal. Refuse deferral and run synchronously under live authority.
	const asyncConfig = toolConfig as unknown as Record<string, unknown>;
	const asyncTransport = String(asyncConfig.transport ?? "");
	const asyncTaskUnsupportedForTool =
		asyncTransport === "external" ||
		asyncTransport === "mcp" ||
		asyncConfig._forwardCallerAuth === true;
	if (asyncTaskRequested && asyncTaskUnsupportedForTool) {
		console.warn(
			JSON.stringify({
				_cm: "asyncGuard",
				tool: tool.toolId,
				transport: asyncTransport,
				forwardsCallerAuth: asyncConfig._forwardCallerAuth === true,
				action: "ran_synchronously",
				reason:
					"_asyncTask not supported for external/mcp transport or caller-auth-forwarding tools; GenericTasksWorkflow cannot replay the credential",
			}),
		);
	}
	// The workflow only dispatches rpc/rest tools with an endpoint (a missing
	// transport replays as rpc). Without the binding or that config, a deferred
	// row could never run, so the call stays synchronous and writes no row.
	const genericTasksWorkflow = (
		agent.env as unknown as {
			GENERIC_TASKS_WORKFLOW?: GenericTasksWorkflowBinding;
		}
	).GENERIC_TASKS_WORKFLOW;
	const asyncTaskDispatchable =
		(asyncTransport === "" ||
			asyncTransport === "rpc" ||
			asyncTransport === "rest") &&
		typeof asyncConfig.endpoint === "string" &&
		asyncConfig.endpoint.length > 0;
	// ── Async-task deferral gate (DO NOT "simplify" the `!executionId` clause) ──
	// `clientSupportsTasks === true` requires the caller opted into the Tasks
	// extension. `!executionId` requires this be a TOP-LEVEL call: Code Mode
	// inner tool invocations always carry an `executionId` (set by the codemode
	// sandbox dispatch path). Inner calls must not defer into an out-of-band
	// task — they run synchronously inside the sandbox turn by design, because
	// an inner call has no protocol channel to emit/poll a task envelope back to
	// the originating Code Mode script. So async-task deferral intentionally
	// applies only to top-level (non-Code-Mode) calls. Dropping `!executionId`
	// would let inner calls strand work in mcp_tasks rows no inner caller polls.
	const asyncTaskEligible =
		asyncTaskRequested &&
		clientSupportsTasks === true &&
		!expectedPolicyCredential &&
		!expectedPolicyProbe &&
		!expectedNativePolicyRevalidate &&
		!executionId &&
		genericTaskOrgId &&
		!destructiveAsyncBlocked &&
		!asyncTaskUnsupportedForTool;
	if (
		asyncTaskEligible &&
		(!asyncTaskDispatchable ||
			typeof genericTasksWorkflow?.create !== "function")
	) {
		log.warn("Generic task deferral unavailable; executing synchronously", {
			event: "tool_execution.task_deferral_unavailable",
			appId: agent.appId,
			toolName: tool.toolId,
			traceId: agent.traceId,
			outcome: "misconfigured",
			reason: asyncTaskDispatchable ? "binding_absent" : "unsupported_config",
		});
	}
	if (
		asyncTaskEligible &&
		genericTaskOrgId &&
		asyncTaskDispatchable &&
		genericTasksWorkflow &&
		typeof genericTasksWorkflow.create === "function"
	) {
		return {
			genericTaskOrgId,
			taskResult: startGenericTask(
				agent,
				tool,
				args,
				asyncConfig,
				genericTaskOrgId,
				genericTasksWorkflow,
				trustLabel,
			),
		};
	}
	return { genericTaskOrgId, taskResult: undefined };
}
