import { z } from "zod";
import { sessionStatementFailure } from "../../agent-failure";
import { AgentUnavailable } from "../../agent-unavailable";

/**
 * T3 was too slow or unreachable to answer. The thread itself may be fine, so
 * callers retry instead of treating the run as lost.
 */
export class T3Unavailable extends AgentUnavailable {}

/** One T3 call ran past its wait; the message names the call and the wait. */
export class T3Slow extends T3Unavailable {
	constructor(
		readonly call: string,
		readonly waitedMs: number,
		tries = 1,
	) {
		super(
			`T3 server did not answer ${call} within ${waitedMs / 1000} s${tries > 1 ? ` (${tries} tries)` : ""}`,
		);
	}
}

const runId = z.string().max(200);
/**
 * Shells, monitors and other tasks the provider started in the background and
 * that have not ended yet. T3 starts a new run on the thread when one ends. A
 * row T3 changed shape for counts as none. `awaited` is set when the agent
 * waits on the task with t3_background_wait.
 */
export const pendingBackgroundTasksSchema = z
	.array(
		z.object({
			taskId: z.string().max(200),
			kind: z.string().max(40).optional().catch(undefined),
			awaited: z.boolean().optional().catch(undefined),
		}),
	)
	.optional()
	.catch(undefined);
export const shellThreadSchema = z.object({
	id: z.string().max(200),
	status: z.string(),
	activeRunId: runId.nullable(),
	latestRunId: runId.nullable(),
	worktreePath: z.string().nullable(),
	providerInstanceId: z.string(),
	runtimeMode: z.string().optional(),
	modelSelection: z.object({ model: z.string() }),
	pendingRuntimeRequest: z
		.object({ blocking: z.boolean().optional() })
		.nullable(),
	pendingBackgroundTasks: pendingBackgroundTasksSchema,
	lastError: z.string().nullish(),
});
export type T3ShellThread = z.infer<typeof shellThreadSchema>;

/** Name what T3 answered, so a refusal under load is not a bare "refused". */
export function refusal(exit: unknown) {
	let cause = "";
	try {
		cause = JSON.stringify(exit) ?? "";
	} catch {
		// An unprintable answer has no cause to show.
	}
	const statementFailure = sessionStatementFailure(cause, "T3 server");
	if (statementFailure) {
		console.error(`[t3] ${statementFailure}`);
		return new T3Unavailable(statementFailure);
	}
	cause = cause.slice(0, 400);
	return new Error(
		cause
			? `T3 server refused the request: ${cause}`
			: "T3 server refused the request",
	);
}

export type T3ConnectionDeps = {
	/** Resolve the loopback WebSocket endpoint of the running T3 server. */
	endpoint(): Promise<URL>;
	/** Issue a bearer for this connection; T3 closes the socket when it expires. */
	issue(): Promise<{ sessionId: string; token: string }>;
	revoke(sessionId: string): Promise<void>;
};
