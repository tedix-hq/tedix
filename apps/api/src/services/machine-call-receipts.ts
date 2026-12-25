/**
 * Receipts for an independent Check: what the machine calls of the Work it
 * reviews did, without their input, output or error text. It opens no other
 * read of a call; `machine-tool-call-read` still decides who reads a result.
 */

import { isMachineChatTurn } from "@tedix/api-contract/schemas/machine-tool-names";
import type { MachineCallReceipt } from "@tedix/api-contract/schemas/machine-tool-calls";
import type { MachineToolCallRow } from "@tedix/db/schema/machines";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { listCitedMachineCallIds } from "@tedix/db/queries/work-items/cited-machine-calls";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { verifiedExternalAgent } from "../rpc/routers/work-items-external-agent-session";
import { commandRecoveryWindow } from "./machine-command-recovery";
import { readQueuedMachineCall } from "./organization-machine";

/** The status line the runner writes first in a command's result. */
const COMMAND_END =
	/^(Exit code -?\d+|Stopped after \d+ seconds \(the timeout\)|Stopped|Ended by signal [A-Z0-9]+)(?:\n|$)/;

function toReceipt(row: MachineToolCallRow): MachineCallReceipt {
	const recovering = commandRecoveryWindow(row) !== null;
	const commandEnd =
		row.status === "done" &&
		(row.tool === "run_command" || row.tool === "stop_command")
			? COMMAND_END.exec(row.result ?? "")?.[1]
			: undefined;
	return {
		callId: row.id,
		machine: row.machineName,
		tool: row.tool,
		status: recovering ? "pending" : row.status,
		...(row.claimedByReporterId === null
			? {}
			: { runnerId: row.claimedByReporterId }),
		refused: row.status === "failed" && !!row.error?.startsWith("Refused: "),
		...(commandEnd === undefined ? {} : { commandEnd }),
		createdAt: row.createdAt,
		...(row.claimedAt === null ? {} : { claimedAt: row.claimedAt }),
		...(row.finishedAt === null || recovering
			? {}
			: { finishedAt: row.finishedAt }),
	};
}

export async function readMachineCallReceipts(
	context: BaseContext,
	orgId: string,
	input: { checkWorkItemId: string; attemptId: string; callIds: string[] },
) {
	const denied = () =>
		createError(
			ErrorCodes.FORBIDDEN,
			"Only the agent holding the current Attempt of an independent Check can read these receipts",
		);
	const agent = await verifiedExternalAgent(context, orgId);
	if (!agent || agent.ownerBound) throw denied();
	const check = await getWorkItemById(context.db, input.checkWorkItemId, orgId);
	if (
		check?.disposition !== "accepted" ||
		check.metadata?.reviewStep !== "check" ||
		!check.reviewOfWorkItemId
	)
		throw denied();
	const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
		orgId,
		workItemId: check.id,
		attemptId: input.attemptId,
		executor: agent.executor,
		sessionId: agent.executor.sessionId,
		externalSessionKey: agent.externalSessionKey,
	}).catch((error: unknown) => {
		if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT")
			throw denied();
		throw error;
	});
	if (!attempt.admissionId || attempt.outcome !== null) throw denied();
	const reviewed = await getWorkItemById(
		context.db,
		check.reviewOfWorkItemId,
		orgId,
	);
	if (!reviewed) throw denied();

	const cited = await listCitedMachineCallIds(context.db, reviewed);
	const callIds = [...new Set(input.callIds.map((id) => id.toLowerCase()))];
	const rows = await Promise.all(
		callIds.map(async (id) =>
			cited.has(id)
				? await readQueuedMachineCall(context, { orgId, id })
				: null,
		),
	);
	const receipts: MachineCallReceipt[] = [];
	const unavailable: string[] = [];
	for (const [index, row] of rows.entries()) {
		// A chat turn is a person's conversation; only its sender reads it.
		if (row && !isMachineChatTurn(row.tool)) receipts.push(toReceipt(row));
		else unavailable.push(callIds[index]!);
	}
	return { reviewedWorkItemId: reviewed.id, receipts, unavailable };
}
