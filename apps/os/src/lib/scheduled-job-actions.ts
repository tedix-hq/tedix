import type {
	OsChatScheduleChange,
	OsScheduleRow,
	OsTediScheduleAction,
	UpdateOsTediScheduleInputSchema,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import type { z } from "zod";
import { osApi } from "@/lib/api";

type ChatJob = Extract<OsScheduleRow, { kind: "chat" }>;
type TediJob = Extract<OsScheduleRow, { kind: "tedi" }>;
export type ScheduledJob = ChatJob | TediJob;

export type ScheduledJobChange =
	| { row: ScheduledJob; action: OsTediScheduleAction }
	| { row: ChatJob; change: Extract<OsChatScheduleChange, { action: "edit" }> }
	| {
			row: TediJob;
			patch: Omit<
				z.infer<typeof UpdateOsTediScheduleInputSchema>,
				"tediId" | "id"
			>;
	  };

export async function changeScheduledJob(change: ScheduledJobChange) {
	const { row } = change;
	const { id } = row;
	if ("patch" in change) {
		await osApi.osWorkspaces.schedules.updateTedi({
			tediId: change.row.tediId,
			id,
			...change.patch,
		});
	} else if ("action" in change && row.kind === "tedi") {
		await osApi.osWorkspaces.schedules.controlTedi({
			tediId: row.tediId,
			id,
			action: change.action,
		});
	} else if (row.kind === "chat") {
		const result = await osApi.osWorkspaces.schedules.updateChat({
			workspaceId: row.workspaceId,
			id,
			change: "change" in change ? change.change : { action: change.action },
		});
		if (!result.updated)
			throw new Error("This schedule is no longer available for that change.");
	}
}
