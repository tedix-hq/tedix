import { contentFreeMcpException, createMcpLogger } from "../log";
import { publishMcpTaskNotification } from "../subscription-publisher";
import {
	GENERIC_TASK_POLL_INTERVAL_MS,
	GENERIC_TASK_TTL_MS,
	newGenericTaskId,
} from "./generic-task-id";
import {
	type CreateGenericTaskInput,
	createGenericTask,
	failUnlaunchedGenericTask,
	getGenericTaskState,
	setGenericTaskWorkflowId,
} from "./generic-task-store";
import {
	resolveToolTrustLabel,
	TOOL_TRUST_META_KEY,
} from "@tedix/mcp-shared/content-sanitize";
import type { AppTool, ServerContext } from "./server-context";
import type { OpenAiWidgetMeta } from "./types";

const log = createMcpLogger("mcp.tool_execution");

export interface GenericTasksWorkflowBinding {
	create(opts: {
		id?: string;
		params: { taskId: string; taskRowId: string; orgId: string };
	}): Promise<{ id: string }>;
	get?(id: string): Promise<{ id: string }>;
}

/**
 * "row_failed": no workflow was asked to run the task, so running the tool
 * synchronously cannot repeat it. "launch_unconfirmed": a workflow may have
 * started, so the tool must not run again here.
 */
type GenericTaskHandoffOutcome =
	| "launched"
	| "launch_unconfirmed"
	| "row_failed";

async function handOffGenericTask(input: {
	agent: ServerContext;
	workflow: GenericTasksWorkflowBinding;
	taskId: string;
	orgId: string;
	toolName: string;
	createInput: CreateGenericTaskInput;
}): Promise<GenericTaskHandoffOutcome> {
	const { agent, workflow, taskId, orgId } = input;
	const fields = {
		appId: agent.appId,
		toolName: input.toolName,
		traceId: agent.traceId,
		taskId,
	};
	const failRow = (message: string) =>
		failUnlaunchedGenericTask(agent.env, taskId, orgId, message).catch(
			(error: unknown) =>
				log.warn("Unlaunched generic task row could not be closed", {
					event: "tool_execution.task_orphan_close_failed",
					...fields,
					outcome: "unavailable",
					error: contentFreeMcpException(error),
				}),
		);
	let taskRowId: string;
	try {
		taskRowId = await createGenericTask(input.createInput);
	} catch (error) {
		log.error("Generic task creation failed; executing synchronously", {
			event: "tool_execution.task_create_failed",
			...fields,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		// The insert may have landed before the failure; no executor exists.
		await failRow("Task setup failed; the tool ran synchronously instead.");
		return "row_failed";
	}
	let instanceId: string;
	try {
		// The task handle is the instance id, so a create that failed after the
		// platform accepted it can be confirmed below and never starts twice.
		instanceId = (
			await workflow.create({
				id: taskId,
				params: { taskId, taskRowId, orgId },
			})
		).id;
	} catch (createError) {
		try {
			if (!workflow.get) throw createError;
			instanceId = (await workflow.get(taskId)).id;
		} catch {
			log.error("Generic task workflow launch could not be confirmed", {
				event: "tool_execution.task_launch_unconfirmed",
				...fields,
				outcome: "unavailable",
				error: contentFreeMcpException(createError),
			});
			// A late-starting instance finds the failed row and exits before
			// dispatch.
			await failRow("Background task launch could not be confirmed.");
			return "launch_unconfirmed";
		}
	}
	try {
		await setGenericTaskWorkflowId(agent.env, taskId, orgId, instanceId);
	} catch (error) {
		log.warn("Generic task workflow id mirror failed", {
			event: "tool_execution.task_workflow_id_mirror_failed",
			...fields,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	}
	return "launched";
}

/** Announce a launched task unless its workflow already settled it. */
async function publishOpenGenericTaskState(
	agent: ServerContext,
	taskId: string,
	orgId: string,
	subjectUserId: string | undefined,
): Promise<void> {
	try {
		const state = await getGenericTaskState(
			agent.env,
			taskId,
			orgId,
			subjectUserId,
		);
		if (state.status !== "working") return;
		await publishMcpTaskNotification({
			env: agent.env,
			appId: agent.appId,
			organizationId: orgId,
			state,
		});
	} catch (error) {
		log.warn("Generic task working notification failed", {
			event: "tool_execution.task_notification_failed",
			appId: agent.appId,
			taskId,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
	}
}

export async function startGenericTask(
	agent: ServerContext,
	tool: AppTool,
	args: Record<string, unknown>,
	asyncConfig: Record<string, unknown>,
	genericTaskOrgId: string,
	genericTasksWorkflow: GenericTasksWorkflowBinding,
	trustLabel: ReturnType<typeof resolveToolTrustLabel>,
) {
	const taskId = newGenericTaskId();
	const nowIso = new Date().toISOString();
	// Snapshot the minimal execution config so the GenericTasksWorkflow can
	// dispatch the tool out-of-band without rebuilding a ServerContext.
	const execConfig = {
		...(typeof asyncConfig.transport === "string"
			? { transport: asyncConfig.transport }
			: {}),
		endpoint: asyncConfig.endpoint as string,
		...(typeof asyncConfig.method === "string"
			? { method: asyncConfig.method }
			: {}),
		...(typeof asyncConfig.responsePath === "string"
			? { responsePath: asyncConfig.responsePath }
			: {}),
	};
	// Capture durable caller-IDENTITY REFERENCES (never a token/scopes/
	// credentialMode) so the workflow can replay the caller's authority on
	// the dispatch and apps/api re-derives the credential leg + re-validates
	// authority server-side. With no caller identity (anonymous/app-only),
	// degrade to a bare service caller scoped to the resolved org — this
	// preserves today's service-binding-only behavior (no regression).
	const ci = agent.callerIdentity;
	const caller = ci
		? {
				...(ci.authType ? { authType: ci.authType } : {}),
				...(ci.userId ? { userId: ci.userId } : {}),
				...(ci.tediId ? { tediId: ci.tediId } : {}),
				organizationId: ci.organizationId ?? genericTaskOrgId,
				...(ci.clientId ? { clientId: ci.clientId } : {}),
				...(ci.kernel === true ? { kernel: true as const } : {}),
				...(agent.connectionLabel
					? { connectionLabel: agent.connectionLabel }
					: {}),
			}
		: { authType: "service" as const, organizationId: genericTaskOrgId };
	// Once task creation starts, finish handing it off to the workflow even
	// if the request is cancelled.
	const handoff = handOffGenericTask({
		agent,
		workflow: genericTasksWorkflow,
		taskId,
		orgId: genericTaskOrgId,
		toolName: tool.toolId,
		createInput: {
			env: agent.env,
			taskId,
			orgId: genericTaskOrgId,
			appId: agent.appId,
			toolName: tool.toolId,
			toolId: tool.id ?? null,
			inputArgs: args,
			caller,
			execConfig,
		},
	});
	agent.ctx.waitUntil?.(handoff);
	const handoffOutcome = await handoff;

	if (handoffOutcome === "launch_unconfirmed") {
		return {
			content: [
				{
					type: "text" as const,
					text: `Could not confirm that "${tool.title}" started as a background task (id ${taskId}). It was not run again here, so it cannot run twice. Check tasks/get for that id before retrying.`,
				},
			],
			structuredContent: null,
			isError: true as const,
			_meta: {
				[TOOL_TRUST_META_KEY]: trustLabel,
			} as OpenAiWidgetMeta,
		};
	}
	if (handoffOutcome === "launched") {
		agent.ctx.waitUntil?.(
			publishOpenGenericTaskState(agent, taskId, genericTaskOrgId, ci?.userId),
		);
		return {
			content: [
				{
					type: "text" as const,
					text: `Started "${tool.title}" as a background task (id ${taskId}). Poll tasks/get for the result.`,
				},
			],
			structuredContent: { taskId, status: "working" },
			_meta: {
				[TOOL_TRUST_META_KEY]: trustLabel,
				"tedix/genericTask": {
					taskId,
					status: "working",
					createdAt: nowIso,
					lastUpdatedAt: nowIso,
					ttlMs: GENERIC_TASK_TTL_MS,
					pollIntervalMs: GENERIC_TASK_POLL_INTERVAL_MS,
				},
			} as unknown as OpenAiWidgetMeta,
		};
	}
	// "row_failed": no workflow was asked to run this task, so the
	// synchronous path is the only execution.
}
