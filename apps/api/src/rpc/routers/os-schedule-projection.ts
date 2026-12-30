import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { Tedi } from "@tedix/db/schema/tedis";

export function projectTediSchedule(
	raw: unknown,
	tedi: Pick<Tedi, "id" | "name" | "displayName"> &
		Partial<Pick<Tedi, "status">>,
	actor: {
		userId: string;
		ownsTedi: boolean;
		canEdit?: boolean;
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
	const ownedGuest = actor && reminder?.userId === actor.userId;
	if (guest ? !ownedGuest : !actor?.ownsTedi && !isSelf) return null;
	const name = guest ? (reminder?.text ?? "Reminder from chat") : raw.name;
	const canManage = actor !== null && raw.source !== "template";
	const canControl =
		canManage && !guest && !reminder && tedi.status !== "paused";
	const expiresAt =
		!guest &&
		!reminder &&
		raw.source !== "template" &&
		(raw.kind === "every" || raw.kind === "cron") &&
		typeof raw.expiresAt === "string" &&
		Number.isFinite(Date.parse(raw.expiresAt))
			? new Date(raw.expiresAt).toISOString()
			: undefined;
	const nextRunAt =
		tedi.status !== "paused" && typeof raw.nextRunAt === "string"
			? raw.nextRunAt
			: null;
	return {
		kind: "tedi",
		id: raw.id,
		tediId: tedi.id,
		name: typeof name === "string" && name ? name : "Scheduled task",
		source: tedi.displayName ?? tedi.name,
		enabled: raw.paused !== true,
		cron: typeof raw.expr === "string" ? raw.expr : null,
		...(typeof raw.timeZone === "string" ? { timeZone: raw.timeZone } : {}),
		...(typeof raw.everyMs === "number"
			? { repeatMinutes: raw.everyMs / 60_000 }
			: {}),
		nextRunAt:
			expiresAt && nextRunAt && Date.parse(nextRunAt) >= Date.parse(expiresAt)
				? null
				: nextRunAt,
		...(expiresAt ? { expiresAt, canExtend: actor?.canEdit === true } : {}),
		...(tedi.status === "paused"
			? { pausedTediName: tedi.displayName ?? tedi.name }
			: {}),
		canManage,
		...(canControl ? { canControl: true as const } : {}),
		...(canControl && actor?.canEdit && typeof raw.message === "string"
			? { edit: { message: raw.message } }
			: {}),
	};
}
