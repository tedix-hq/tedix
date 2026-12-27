/**
 * Wakes a tedi once when a background command or a review it started on a
 * machine ends, in the conversation it named when it started it, so it can tell
 * the person the result. The wake names the call and the exit status only:
 * the command's output is the machine's text, and the tedi reads it itself.
 */

import { MACHINE_REVIEW_TOOL } from "@tedix/api-contract/schemas/machine-tool-names";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OrganizationMachineStoredCall } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { readStoredMachineToolInput } from "./machine-claim-round";
import { readQueuedMachineCall } from "./organization-machine";

/** The tools whose end is reported to the tedi that asked. */
const isWakingTool = (tool: string) =>
	tool === "run_command" || tool === MACHINE_REVIEW_TOOL;

/** The runner's first result line, read only in the shapes it writes. */
function endedAs(call: OrganizationMachineStoredCall): string {
	const status = (call.result ?? "").split("\n", 1)[0] ?? "";
	const exit = /^Exit code (-?\d{1,3})$/.exec(status);
	if (exit) return `finished (exit code ${exit[1]})`;
	const timeout = /^Stopped after (\d{1,5}) seconds \(the timeout\)$/.exec(
		status,
	);
	if (timeout) return `was stopped at its ${timeout[1]}-second timeout`;
	if (status === "Stopped") return "was stopped";
	const signal = /^Ended by signal ([A-Z0-9]{1,12})$/.exec(status);
	if (signal) return `ended by signal ${signal[1]}`;
	return call.status === "failed" ? "failed" : "ended";
}

export function machineCommandWakeContent(
	call: OrganizationMachineStoredCall,
): string {
	const machine = JSON.stringify(call.machineName);
	const what =
		call.tool === MACHINE_REVIEW_TOOL ? "review" : "background command";
	const ended =
		call.tool !== MACHINE_REVIEW_TOOL
			? endedAs(call)
			: call.status === "failed"
				? "failed or was refused"
				: "is ready";
	return `[System: your ${what} on machine ${machine} ${ended}. Read its output with read_machine_tool_result (callId ${call.id}) and tell the person the result.]`;
}

/** Wake the tedi of each background command this round stored; never throws. */
export async function wakeMachineCommandRequesters(
	db: DbQueryClient,
	bindings: object,
	orgId: string,
	calls: OrganizationMachineStoredCall[],
): Promise<void> {
	const commands = calls.filter(
		(call) => isWakingTool(call.tool) && call.requestedByType === "tedi",
	);
	await Promise.all(
		commands.map(async (call) => {
			try {
				const row = await readQueuedMachineCall(
					{ env: bindings },
					{ orgId, id: call.id },
				);
				if (!row) return;
				const { input, replyConversationId } = readStoredMachineToolInput(
					row.input,
				);
				if (
					(call.tool === "run_command" && input.background !== true) ||
					!replyConversationId
				)
					return;
				const content = machineCommandWakeContent(call);
				const [{ createContext }, { buildInternalServiceBindingContext }] =
					await Promise.all([
						import("../rpc/context"),
						import("../rpc/routers/kernel/internal-service-binding-context"),
					]);
				const context = buildInternalServiceBindingContext(
					createContext(
						new Request("https://api/internal/machine-command-wake"),
						bindings as CloudflareEnv,
					),
					orgId,
				);
				if (replyConversationId.startsWith("home:")) {
					// A Home chat is the person's conversation: the tedi answers
					// there as its delegate, like an agent-run-ended notice.
					const { enqueueHomeMessage } =
						await import("./agent-run-ended-notice");
					const result = await enqueueHomeMessage(
						context,
						{
							organizationId: orgId,
							conversationId: replyConversationId,
							delegateToTediId: call.requestedById,
							idempotencyKey: `machine-command-ended-${call.id}`,
							content,
						},
						{ machineCommandEnded: true },
					);
					if (result.status === "failed")
						throw new Error("Home did not accept the wake");
					return;
				}
				const queue = (bindings as Partial<CloudflareEnv>).AUTOMATION_EVENTS;
				if (!queue)
					throw new Error("Automation queue binding is not configured");
				await queue.send({
					kind: "tedi_turn",
					organizationId: orgId,
					tediId: call.requestedById,
					conversationId: replyConversationId,
					idempotencyKey: `machine-command-ended:${call.id}`,
					source: "machine-command",
					content,
				});
			} catch (error) {
				console.warn("[machine-command-wake] the tedi was not woken", {
					callId: call.id,
					exception: safeExceptionTopology(error),
				});
			}
		}),
	);
}
