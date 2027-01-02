import { isMachineChatTurn } from "@tedix/api-contract/schemas/machine-tool-names";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { browserChatKey } from "./browser-chat-key";
import { readStoredMachineToolInput } from "./machine-claim-round";
import type { MachineToolRequester } from "./machine-change-records";
import { commandRecoveryWindow } from "./machine-command-recovery";
import { toMachineToolCall } from "./machine-tool-call-model";
import { readQueuedMachineCall } from "./organization-machine";

/** A call, for the one who queued it or an organization admin. */
export async function readMachineToolCallFor(
	deps: Pick<BaseContext, "db" | "env">,
	params: {
		orgId: string;
		requester: MachineToolRequester & { admin: boolean };
		callId: string;
		workspaceBrowser?: { personId: string; chat: string };
	},
) {
	const call = await readQueuedMachineCall(deps, {
		orgId: params.orgId,
		id: params.callId,
	});
	const own =
		call?.requestedByType === params.requester.type &&
		call.requestedById === params.requester.id;
	// One answer for "no such call" and "not yours": a call id tells nothing.
	if (
		!call ||
		(!own && (isMachineChatTurn(call.tool) || !params.requester.admin))
	)
		throw createError(ErrorCodes.NOT_FOUND, "Machine tool call not found");
	if (call.tool === "browser_tab") {
		const stored = readStoredMachineToolInput(call.input);
		const scope = params.workspaceBrowser;
		if (
			stored.approvedMachineOwner &&
			(stored.browserAccess || stored.browserMessageAt) &&
			(!own ||
				scope?.personId !== stored.approvedMachineOwner ||
				stored.commandSession !==
					(await browserChatKey(deps.env, {
						...scope,
						orgId: params.orgId,
						requester: params.requester,
						kind: "workspace",
					})))
		)
			throw createError(ErrorCodes.NOT_FOUND, "Machine tool call not found");
	}
	return toMachineToolCall(
		commandRecoveryWindow(call)
			? { ...call, status: "pending", finishedAt: null }
			: call,
	);
}
