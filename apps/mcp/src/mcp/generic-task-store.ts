/**
 * Generic server-side MCP Tasks store helpers.
 *
 * Backs config-driven async tools (`config._asyncTask === true`) that have no
 * first-class run ledger. Home runs project `kernel_runtime_runs` and per-tedi
 * runs project `tedi_runtime_events`; this store is only for generic tools.
 */

import type { DbClient } from "@tedix/db/client";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import type { McpTask, NewMcpTask } from "@tedix/db/schema/mcp-tasks";
import { mcpTasks } from "@tedix/db/schema-pg/tables/mcp";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	McpTaskError,
	type McpTaskState,
	type McpTaskStatus,
} from "@tedix/mcp-shared/tasks";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
	GENERIC_TASK_POLL_INTERVAL_MS,
	GENERIC_TASK_TTL_MS,
	isGenericTaskExpired,
} from "./generic-task-id";

/**
 * Minimal execution snapshot the GenericTasksWorkflow needs to dispatch the
 * tool out-of-band without re-resolving ServerContext. Captured at task
 * creation from `tool.config`. Only `rpc`/`rest`-transport tools are executable
 * from the workflow today; other transports are recorded but reported as a
 * documented seam.
 */
export interface GenericTaskExecConfig {
	transport?: string;
	endpoint?: string;
	method?: string;
	responsePath?: string;
}

/**
 * Durable caller-identity REFERENCES captured at task-creation so the detached
 * GenericTasksWorkflow can replay the caller's authority context (not the
 * caller's credentials) on the out-of-band dispatch, and apps/api can re-derive
 * the correct credential leg + re-validate authority server-side.
 *
 * SECURITY — what is deliberately absent and why:
 *  - no `token`/`bearer`/`accessToken`: a stored bearer is a long-lived
 *    credential at rest and a confused-deputy seed. Service-binding is the trust
 *    anchor for the replay; apps/api resolves the credential server-side from
 *    these identity references.
 *  - no `scopes`: caller scopes are ingress authority and must not become a
 *    stored confused-deputy capability. The detached workflow delegates exact
 *    API procedure scopes from its code-owned endpoint map instead.
 *  - no `credentialMode`: it can STEER credential resolution
 *    (e.g. aih-m2m vs user vs tedi); letting apps/api re-derive it from the
 *    identity references server-side keeps the resolver authoritative.
 */
export interface CapturedCaller {
	authType?: string;
	userId?: string;
	tediId?: string;
	organizationId?: string;
	clientId?: string;
	kernel?: boolean;
	connectionLabel?: string;
}

export interface CreateGenericTaskInput {
	env: CoreStoreEnv;
	taskId: string;
	orgId: string;
	appId: string;
	toolName: string;
	toolId?: string | null;
	requestId?: string | null;
	method?: string;
	/** Tool input snapshot — recorded so the executor can run out-of-band. */
	inputArgs?: Record<string, unknown>;
	/** Execution config snapshot — lets the workflow dispatch without ServerContext. */
	execConfig?: GenericTaskExecConfig;
	/**
	 * Durable caller-identity references (never a token) so the workflow can
	 * replay the caller's authority on the dispatch and apps/api can re-derive
	 * the credential leg + re-validate authority server-side.
	 */
	caller?: CapturedCaller;
	ttlMs?: number;
	pollIntervalMs?: number;
	workflowId?: string | null;
}

/** Resolve the handle inside the caller's organization; handles are unique. */
async function selectOrgTask(
	db: DbClient,
	taskId: string,
	orgId: string,
): Promise<McpTask | undefined> {
	const [row] = await db
		.select()
		.from(mcpTasks)
		.where(and(eq(mcpTasks.taskId, taskId), eq(mcpTasks.orgId, orgId)))
		.limit(1);
	return row;
}

/** Keep the resolved handle and owner on every later statement, including workflow retries. */
export function genericTaskMatch(
	row: Pick<McpTask, "id" | "taskId" | "orgId" | "appId">,
) {
	return and(
		eq(mcpTasks.id, row.id),
		eq(mcpTasks.orgId, row.orgId),
		eq(mcpTasks.taskId, row.taskId),
		eq(mcpTasks.appId, row.appId),
	);
}

function openTaskMatch(row: McpTask) {
	return and(
		genericTaskMatch(row),
		row.subjectUserId === null
			? isNull(mcpTasks.subjectUserId)
			: eq(mcpTasks.subjectUserId, row.subjectUserId),
		inArray(mcpTasks.status, ["working", "input_required"]),
	);
}

/** Build the `input_requests` JSON column from the input + exec-config snapshot. */
function buildInputRequests(
	input: CreateGenericTaskInput,
): ReturnType<typeof toJsonRecord> | null {
	if (!input.inputArgs && !input.execConfig && !input.caller) return null;
	return toJsonRecord({
		...(input.inputArgs ? { input: input.inputArgs } : {}),
		...(input.execConfig ? { execConfig: input.execConfig } : {}),
		...(input.caller ? { caller: input.caller } : {}),
	});
}

/**
 * Deterministic internal row id for one (organization, public handle) pair.
 *
 * Concurrent creates of the same handle within an organization agree on it.
 */
async function genericTaskRowId(
	orgId: string,
	taskId: string,
): Promise<string> {
	const hex = await sha256Hex(JSON.stringify(["mcp_task", orgId, taskId]));
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Insert a `working` generic task row and return its internal row id.
 *
 * Return the existing row on a same-organization retry. The insert can lose to
 * the deterministic primary key or the global task handle constraint. Re-read
 * inside the organization so a cross-org collision never returns another
 * tenant's row.
 */
export async function createGenericTask(
	input: CreateGenericTaskInput,
): Promise<string> {
	const db = coreDb(input.env);
	const existing = await selectOrgTask(db, input.taskId, input.orgId);
	if (existing) return existing.id;
	const now = new Date();
	const ttlMs = input.ttlMs ?? GENERIC_TASK_TTL_MS;
	const row: NewMcpTask = {
		id: await genericTaskRowId(input.orgId, input.taskId),
		taskId: input.taskId,
		orgId: input.orgId,
		subjectUserId: input.caller?.userId ?? null,
		appId: input.appId,
		toolId: input.toolId ?? null,
		toolName: input.toolName,
		requestId: input.requestId ?? null,
		method: input.method ?? "tools/call",
		status: "working",
		ttlMs,
		pollIntervalMs: input.pollIntervalMs ?? GENERIC_TASK_POLL_INTERVAL_MS,
		inputRequests: buildInputRequests(input),
		inputResponses: null,
		result: null,
		error: null,
		workflowId: input.workflowId ?? null,
		cancelRequestedAt: null,
		createdAt: now.toISOString(),
		updatedAt: now.toISOString(),
		expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
	};
	await db.insert(mcpTasks).values(row).onConflictDoNothing();
	const resolved = await selectOrgTask(db, input.taskId, input.orgId);
	if (resolved) return resolved.id;
	throw new Error(
		`Generic task insert for ${input.taskId} left no readable row`,
	);
}

/**
 * Persist the Cloudflare Workflow instance id onto an existing generic-task
 * row. The id only exists after `workflow.create(...)`, so this is a follow-up
 * update to the `working` row written by {@link createGenericTask}. Best-effort
 * mirror — keeps the indexed `workflow_id` column populated so the workflow
 * writer and operators can correlate a task to its driving instance.
 */
export async function setGenericTaskWorkflowId(
	env: CoreStoreEnv,
	taskId: string,
	orgId: string,
	workflowId: string,
): Promise<void> {
	const db = coreDb(env);
	const row = await selectOrgTask(db, taskId, orgId);
	if (!row) return;
	await db
		.update(mcpTasks)
		.set({ workflowId, updatedAt: new Date().toISOString() })
		.where(genericTaskMatch(row));
}

/**
 * Fail a row whose workflow handoff was never confirmed. Only a `working` row
 * with no recorded workflow id moves, so a row an executor already claimed or
 * settled keeps its state. A late-starting workflow instance then sees the
 * terminal row and exits before dispatch.
 */
export async function failUnlaunchedGenericTask(
	env: CoreStoreEnv,
	taskId: string,
	orgId: string,
	message: string,
): Promise<void> {
	const db = coreDb(env);
	const row = await selectOrgTask(db, taskId, orgId);
	if (!row) return;
	await db
		.update(mcpTasks)
		.set({
			status: "failed",
			error: { code: -32_603, message },
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				genericTaskMatch(row),
				eq(mcpTasks.status, "working"),
				isNull(mcpTasks.workflowId),
			),
		);
}

/**
 * Read the routing snapshot (`input_requests.input`) persisted on a task row,
 * org-scoped. Used by non-`generic-` task namespaces (e.g. `os-gadget-…`,
 * os-gadget-task.ts) that use this store purely as a durable ROUTING record
 * while the authoritative task state lives in a first-class ledger resolved
 * live at `tasks/get`. Missing/foreign rows and rows without a snapshot
 * project as null — the caller owns the not-found mapping.
 */
export async function readGenericTaskInputSnapshot(
	env: CoreStoreEnv,
	taskId: string,
	orgId: string,
	subjectUserId?: string,
): Promise<Record<string, unknown> | null> {
	const db = coreDb(env);
	const row = await selectOrgTask(db, taskId, orgId);
	// A user-owned row another subject names is indistinguishable from not-found.
	if (
		!row ||
		(row.subjectUserId !== null && row.subjectUserId !== subjectUserId)
	)
		return null;
	const snapshot = row.inputRequests as Record<string, unknown> | null;
	const input = snapshot?.input;
	return typeof input === "object" && input !== null && !Array.isArray(input)
		? (input as Record<string, unknown>)
		: null;
}

/**
 * Project a stored generic task row to MCP task state, scoped by org. A row for
 * a different org (or an unknown id) projects as not-found (`-32602`).
 */
export async function getGenericTaskState(
	env: CoreStoreEnv,
	taskId: string,
	orgId: string,
	subjectUserId?: string,
): Promise<McpTaskState> {
	const db = coreDb(env);
	const row = await selectOrgTask(db, taskId, orgId);
	if (
		!row ||
		(row.subjectUserId !== null && row.subjectUserId !== subjectUserId)
	)
		throw McpTaskError.notFound(taskId);

	let status = row.status as McpTaskStatus;
	let statusMessage: string | undefined;

	// TTL expiry — a non-terminal task past its expiry projects as failed and is
	// flipped in the store so cleanup/readback is consistent.
	if (isGenericTaskExpired(row.expiresAt, status)) {
		const [expired] = await db
			.update(mcpTasks)
			.set({
				status: "failed",
				error: {
					code: -32_603,
					message: "Task expired before completion (TTL elapsed).",
				},
				updatedAt: new Date().toISOString(),
			})
			.where(openTaskMatch(row))
			.returning({ id: mcpTasks.id });
		if (!expired) return getGenericTaskState(env, taskId, orgId, subjectUserId);
		status = "failed";
		statusMessage = "Task expired before completion.";
	}

	const state: McpTaskState = {
		taskId: row.taskId,
		status,
		createdAt: row.createdAt,
		lastUpdatedAt: row.updatedAt,
		ttlMs: row.ttlMs ?? null,
	};
	if (statusMessage) state.statusMessage = statusMessage;
	if (status === "working" || status === "input_required") {
		state.pollIntervalMs = row.pollIntervalMs ?? GENERIC_TASK_POLL_INTERVAL_MS;
	}
	if (status === "input_required" && row.inputRequests) {
		state.inputRequests = row.inputRequests;
	}
	if (status === "completed" && row.result) {
		state.result = row.result;
	}
	if (status === "failed") {
		const err = row.error as {
			code?: unknown;
			message?: unknown;
			data?: unknown;
		} | null;
		state.error = {
			code: typeof err?.code === "number" ? err.code : -32_603,
			message:
				typeof err?.message === "string"
					? err.message
					: (statusMessage ?? "Task failed"),
			...(err && "data" in err ? { data: err.data } : {}),
		};
	}
	return state;
}

/**
 * Settle a still-open task from outside its own executor (a flow.watch run
 * ends in skill-runtime, not in GenericTasksWorkflow). Only a non-terminal row
 * moves, so a repeated or late report is a no-op. Returns the row's app id when
 * this call settled it, so the caller can publish the notification.
 */
export async function settleGenericTask(
	env: CoreStoreEnv,
	taskId: string,
	orgId: string,
	outcome:
		| { status: "completed"; result: Record<string, unknown> }
		| { status: "failed"; error: { code: number; message: string } }
		| { status: "cancelled" },
): Promise<{ appId: string } | null> {
	const db = coreDb(env);
	const row = await selectOrgTask(db, taskId, orgId);
	if (!row || (row.status !== "working" && row.status !== "input_required"))
		return null;
	const [settled] = await db
		.update(mcpTasks)
		.set({
			status: outcome.status,
			...(outcome.status === "completed"
				? { result: toJsonRecord(outcome.result) }
				: {}),
			...(outcome.status === "failed" ? { error: outcome.error } : {}),
			updatedAt: new Date().toISOString(),
		})
		.where(openTaskMatch(row))
		.returning({ appId: mcpTasks.appId });
	return settled ?? null;
}

/**
 * Cooperative cancellation — set `cancel_requested_at` and, if still working,
 * mark the task cancelled. The Workflow re-reads the marker before writing a
 * terminal result so a late-landing execution still loses to the cancel.
 */
export async function cancelGenericTask(
	env: CoreStoreEnv,
	taskId: string,
	orgId: string,
	subjectUserId?: string,
): Promise<McpTaskState> {
	const db = coreDb(env);
	const row = await selectOrgTask(db, taskId, orgId);
	if (
		!row ||
		(row.subjectUserId !== null && row.subjectUserId !== subjectUserId)
	)
		throw McpTaskError.notFound(taskId);

	const status = row.status as McpTaskStatus;
	if (status === "completed" || status === "failed" || status === "cancelled") {
		throw new McpTaskError(
			-32_000,
			`Task is already ${status}; nothing to cancel.`,
			{ taskId, status },
		);
	}

	const now = new Date().toISOString();
	await db
		.update(mcpTasks)
		.set({ status: "cancelled", cancelRequestedAt: now, updatedAt: now })
		.where(openTaskMatch(row));

	return getGenericTaskState(env, taskId, orgId, subjectUserId);
}

/**
 * Store mid-flight input responses (MRTR). Records `input_responses` and, when
 * the task was awaiting input, returns it to `working` so the executor can
 * resume. Unknown/foreign tasks → not-found.
 */
export async function updateGenericTaskInput(
	env: CoreStoreEnv,
	taskId: string,
	orgId: string,
	inputResponses: Record<string, unknown>,
	subjectUserId?: string,
): Promise<void> {
	const db = coreDb(env);
	const row = await selectOrgTask(db, taskId, orgId);
	if (
		!row ||
		(row.subjectUserId !== null && row.subjectUserId !== subjectUserId)
	)
		throw McpTaskError.notFound(taskId);

	const status = row.status as McpTaskStatus;
	if (status === "completed" || status === "failed" || status === "cancelled") {
		throw new McpTaskError(
			-32_000,
			`Task is already ${status}; cannot submit input.`,
			{ taskId, status },
		);
	}

	const merged = {
		...row.inputResponses,
		...inputResponses,
	};
	const [updated] = await db
		.update(mcpTasks)
		.set({
			inputResponses: toJsonRecord(merged),
			// Resume work if we were blocked on input.
			...(status === "input_required" ? { status: "working" as const } : {}),
			updatedAt: new Date().toISOString(),
		})
		.where(openTaskMatch(row))
		.returning({ id: mcpTasks.id });
	if (!updated) throw McpTaskError.notFound(taskId);
}
