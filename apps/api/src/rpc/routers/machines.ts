/**
 * Machines and their tool calls. A runner names its machine in its health
 * reports and lists the tools the machine accepts; a member or a tedi queues
 * a call for that machine; the machine's runner claims the call and returns a
 * bounded result. A machine lists the write tools only when its owner switched
 * them on in the runner's settings on that machine; nothing here can.
 */

import { browserChatProcedure } from "./machines-browser-chat";
import {
	claimSharedBrowserCallsProcedure,
	claimToolCallsProcedure,
} from "./machines-claims";
import {
	linkDeviceProcedure,
	listDevicesProcedure,
	revokeDeviceProcedure,
} from "./machines-devices";
import {
	createGrantProcedure,
	listGrantsProcedure,
	revokeGrantProcedure,
} from "./machines-grants";
import { machinesOs } from "./machines-implementer";
import { exportStateProcedure, restoreStateProcedure } from "./machines-state";
import {
	listProcedure,
	listToolCallsProcedure,
	readCallReceiptsProcedure,
	readToolCallProcedure,
	requestToolCallProcedure,
} from "./machines-tool-calls";

export const machinesContractRouter = machinesOs.router({
	list: listProcedure,
	requestToolCall: requestToolCallProcedure,
	readToolCall: readToolCallProcedure,
	readCallReceipts: readCallReceiptsProcedure,
	listToolCalls: listToolCallsProcedure,
	browserChat: browserChatProcedure,
	listDevices: listDevicesProcedure,
	linkDevice: linkDeviceProcedure,
	revokeDevice: revokeDeviceProcedure,
	claimSharedBrowserCalls: claimSharedBrowserCallsProcedure,
	claimToolCalls: claimToolCallsProcedure,
	exportState: exportStateProcedure,
	restoreState: restoreStateProcedure,
	listGrants: listGrantsProcedure,
	createGrant: createGrantProcedure,
	revokeGrant: revokeGrantProcedure,
});
