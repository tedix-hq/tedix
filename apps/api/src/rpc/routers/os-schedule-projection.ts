import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { Tedi } from "@tedix/db/schema/tedis";

export function projectTediSchedule(
	raw: unknown,
	tedi: Pick<Tedi, "id" | "name" | "displayName">,
	actor: {
		userId: string;
		ownsTedi: boolean;
		legacyTargets?: ReadonlySet<string>;
	} | null,
	isSelf: boolean,
): OsScheduleRow | null {
	if (
		!isRecord(raw) ||
		raw.callback !== "onCronFire" ||
		typeof raw.id !== "string"
	)
		return null;
	const target = typeof raw.sessionTarget === "string" ? raw.sessionTarget : "";
	const guest = target.startsWith("workspace-reminder:");
	const reminder = isRecord(raw.guestReminder) ? raw.guestReminder : null;
	const ownedGuest =
		actor &&
		(reminder
			? reminder.userId === actor.userId
			: actor.legacyTargets?.has(target));
	if (guest ? !ownedGuest : !actor?.ownsTedi && !isSelf) return null;
	const name = guest ? (reminder?.text ?? "Reminder from chat") : raw.name;
	return {
		kind: "tedi",
		id: raw.id,
		tediId: tedi.id,
		name: typeof name === "string" && name ? name : "Scheduled task",
		source: tedi.displayName ?? tedi.name,
		enabled: true,
		cron: typeof raw.expr === "string" ? raw.expr : null,
		nextRunAt: typeof raw.nextRunAt === "string" ? raw.nextRunAt : null,
		canManage: actor !== null && raw.source !== "template",
	};
}
