import type {
	MachineToolCall,
	RequestMachineToolCallInputSchema,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import { cleanSavedText } from "@tedix/api-contract/utils/withhold-quoting-rows";
import type { MachineToolCallRow } from "@tedix/db/schema/machines";
import type * as z from "zod";

export type MachineCallRequest = z.infer<
	typeof RequestMachineToolCallInputSchema
>;

/** A call as readers get it. The saved answer may quote a billing answer. */
export function toMachineToolCall(row: MachineToolCallRow): MachineToolCall {
	return {
		callId: row.id,
		machine: row.machineName,
		tool: row.tool,
		status: row.status,
		...(row.result === null ? {} : { result: cleanSavedText(row.result) }),
		...(row.error === null ? {} : { error: row.error }),
		createdAt: row.createdAt,
		...(row.claimedAt === null
			? {}
			: {
					queueWaitMs: Math.max(
						0,
						Date.parse(row.claimedAt) - Date.parse(row.createdAt),
					),
				}),
		...(row.finishedAt === null ? {} : { finishedAt: row.finishedAt }),
	};
}
