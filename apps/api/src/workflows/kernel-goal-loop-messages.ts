import { createRouterClient } from "@orpc/server";
import type { DbClient } from "@tedix/db/client";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { ChatPerson } from "../rpc/context";
import { type BaseContext, createContext } from "../rpc/orpc";
import { kernelRuntimeContractRouter } from "../rpc/routers/kernel-runtime";

export const FINAL_ASSISTANT_MESSAGE_CHAR_CAP = 8_192;

export function internalKernelContext(
	env: CloudflareEnv,
	organizationId: string,
	/** The person whose chat the runs are shown in. */
	chatPerson?: ChatPerson,
): BaseContext {
	const headers = new Headers();
	headers.set("X-Service-Binding", "true");
	headers.set("X-Tedix-Org-Id", organizationId);
	const base = createContext(
		new Request("https://api/internal/kernel-goal-loop", { headers }),
		env,
	);
	return {
		...base,
		organizationId,
		headers,
		authType: "service-binding",
		tediScopes: ["tedis:write", "tedis:read"],
		...(chatPerson ? { chatPerson } : {}),
	};
}

export function kernelRuntimeClient(
	env: CloudflareEnv,
	organizationId: string,
	chatPerson?: ChatPerson,
) {
	return createRouterClient(kernelRuntimeContractRouter, {
		context: internalKernelContext(env, organizationId, chatPerson),
	});
}

/**
 * Pure pick: the first (DESC-ordered) row that is an assistant message with
 * non-empty content, capped and trimmed. Split out from the DB read below so
 * the picking/truncation logic is unit-testable without a live D1 binding.
 */
export function pickFinalAssistantMessageContent(
	rows: Array<{ payload: unknown }>,
): string | null {
	for (const row of rows) {
		const payload = row.payload as Record<string, unknown> | null;
		if (payload?.role !== undefined && payload.role !== "assistant") continue;
		const content =
			typeof payload?.content === "string" ? payload.content.trim() : "";
		if (!content) continue;
		return content.length > FINAL_ASSISTANT_MESSAGE_CHAR_CAP
			? content.slice(0, FINAL_ASSISTANT_MESSAGE_CHAR_CAP)
			: content;
	}
	return null;
}

/**
 * Read ONLY the run's own final assistant message (the latest
 * `message.completed` content) straight from `kernel_runtime_events` — the
 * Home-run-scoped analog of `readChildRunFinalAssistantMessage` (which reads
 * a DELEGATED child tedi's own event stream instead). Fail-soft: null on error,
 * same discipline as its child-run counterpart.
 */
export async function readHomeRunFinalAssistantMessage(
	db: DbClient,
	input: { organizationId: string; runId: string },
): Promise<string | null> {
	try {
		const rows = await listKernelRuntimeEvents(db, {
			organizationId: input.organizationId,
			runId: input.runId,
			kind: "message.completed",
			order: "desc",
			limit: 20,
		});
		return pickFinalAssistantMessageContent(rows);
	} catch (error) {
		console.warn({
			component: "kernel-goal-loop",
			event: "final_assistant_message_read_failed",
			organizationId: input.organizationId,
			runId: input.runId,
			exception: safeExceptionTopology(error),
		});
		return null;
	}
}
