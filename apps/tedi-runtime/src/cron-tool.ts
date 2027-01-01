import {
	type CronFirePayload,
	type ScheduleLike,
	scheduleToCronJob,
} from "./cron-schedule";
import { executeCronTool } from "./cron-tool-execution";
import type { CronToolInput } from "./cron-tool-input";
import {
	editableCronReceipt,
	editableScheduleRow,
	serializeCronChange,
} from "./editable-cron-jobs";
import { cronInventory } from "./editable-crons";
import type { RuntimeCronHost } from "./runtime-cron";

/** Only the tedi's one-time reminders created for this sender and chat. */
export async function guestReminderCron(
	host: RuntimeCronHost,
	input: CronToolInput,
	sessionKey: string,
	reminder?: CronFirePayload["guestReminder"],
): Promise<unknown> {
	const owned = (schedule: ScheduleLike | null | undefined) => {
		const payload = schedule?.payload as Partial<CronFirePayload> | undefined;
		return (
			schedule?.callback === "onCronFire" &&
			schedule.type === "scheduled" &&
			payload?.source === "tool" &&
			payload.sessionKey === sessionKey &&
			payload.name?.startsWith("chat-reminder-") === true
		);
	};
	switch (input.action) {
		case "add":
			return cronTool(host, input, sessionKey, { guestReminder: reminder });
		case "list": {
			const { native, editable } = await cronInventory(host);
			return {
				ok: true,
				jobs: [
					...native.filter(owned).map(scheduleToCronJob),
					...editable
						.filter((job) => owned(editableScheduleRow(job)))
						.map(editableCronReceipt),
				],
			};
		}
		case "remove":
			return serializeCronChange(host.ctx.storage, () =>
				executeCronTool(host, input, sessionKey, owned),
			);
		default:
			return {
				ok: false,
				error: "This chat can only add, list or cancel reminders.",
			};
	}
}

export type CronToolStamp = Pick<
	CronFirePayload,
	"guestReminder" | "scheduledBy"
> & {
	expectedScheduledBy?: string;
};

export async function cronTool(
	host: RuntimeCronHost,
	input: CronToolInput,
	boundSessionKey?: string,
	stamp: CronToolStamp = {},
): Promise<unknown> {
	if (
		input.action === "run" ||
		input.action === "list" ||
		input.action === "status"
	) {
		return executeCronTool(host, input, boundSessionKey);
	}
	return serializeCronChange(host.ctx.storage, () =>
		executeCronTool(host, input, boundSessionKey, undefined, stamp),
	);
}
