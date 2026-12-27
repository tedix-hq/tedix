import {
	EDITABLE_CRON_CALLBACK,
	editableScheduleRow,
	listEditableCrons,
} from "./editable-cron-jobs";
import { cronToolInput } from "./cron-tool-input";
import {
	type AdminScheduleSnapshot,
	scheduleToAdminSchedule,
} from "./cron-schedule";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function manageSchedules(
	host: Pick<
		RuntimeRequestHost,
		"unknownRecord" | "listSchedules" | "cronTool" | "ctx" | "state" | "name"
	>,
	request: Request,
	url: URL,
): Promise<Response> {
	if (url.pathname === "/__admin/schedules/cancel") {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		const input = host.unknownRecord(await request.json().catch(() => null));
		if (
			typeof input?.id !== "string" ||
			typeof input.userId !== "string" ||
			typeof input.ownsTedi !== "boolean"
		)
			return Response.json(
				{ error: "Invalid schedule request" },
				{ status: 400 },
			);
		const row = (await host.listSchedules()).find(
			(item) => item.id === input.id,
		);
		const schedule = row ? scheduleToAdminSchedule(row) : null;
		if (
			!schedule ||
			schedule.callback !== "onCronFire" ||
			schedule.source === "template"
		)
			return Response.json({ removed: false }, { status: 404 });
		const guest = schedule.sessionTarget?.startsWith("workspace-reminder:");
		const ownsGuest = schedule.guestReminder?.userId === input.userId;
		if (guest ? !ownsGuest : !input.ownsTedi)
			return Response.json({ removed: false }, { status: 404 });
		const result = host.unknownRecord(
			await host.cronTool({ action: "remove", id: schedule.id }),
		);
		if (result?.protected)
			return Response.json({ removed: false }, { status: 409 });
		return Response.json({ removed: result?.removed === true });
	}
	if (
		url.pathname === "/__admin/schedules/create" ||
		url.pathname === "/__admin/schedules/update"
	) {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		const update = url.pathname === "/__admin/schedules/update";
		const body = host.unknownRecord(await request.json().catch(() => null));
		const job = host.unknownRecord(body?.job);
		const id = typeof body?.id === "string" ? body.id.trim() : "";
		const session =
			typeof body?.sessionKey === "string" && body.sessionKey.trim()
				? body.sessionKey.trim()
				: undefined;
		const parsed = cronToolInput.safeParse({
			action: update ? "edit" : "add",
			...(update ? { id } : {}),
			job: update && session ? { ...job, sessionTarget: session } : job,
		});
		if (
			!parsed.success ||
			(update && !id) ||
			(!update && String(job?.name ?? "").startsWith("chat-reminder-"))
		)
			return Response.json(
				{ error: "Invalid schedule request" },
				{ status: 400 },
			);
		if (update) {
			const current =
				[...(await listEditableCrons(host.ctx.storage)).values()]
					.map(editableScheduleRow)
					.find((row) => row.id === id) ??
				(await host.listSchedules()).find((row) => row.id === id);
			const schedule = current ? scheduleToAdminSchedule(current) : null;
			if (
				!schedule ||
				schedule.callback !== "onCronFire" ||
				schedule.guestReminder ||
				schedule.sessionTarget?.startsWith("workspace-reminder:")
			)
				return Response.json({ ok: false }, { status: 404 });
		}
		const result = host.unknownRecord(
			await host.cronTool(
				parsed.data,
				session,
				// The signed-in member, as the API verified them.
				typeof body?.scheduledBy === "string" ? body.scheduledBy : undefined,
			),
		);
		if (result?.protected) return Response.json(result, { status: 409 });
		return Response.json(
			result ?? { ok: false, error: "The tedi scheduler returned no result" },
		);
	}

	// The Schedule tab reads logical cron jobs alongside maintenance schedules.
	if (request.method !== "GET") {
		return new Response("Method Not Allowed", { status: 405 });
	}
	let schedules: AdminScheduleSnapshot[] = [];
	let scheduleError: string | undefined;
	try {
		schedules = await readAdminSchedules(host);
	} catch (err) {
		scheduleError = err instanceof Error ? err.message : String(err);
	}
	return Response.json({
		ok: true,
		tediId: host.state.tediId ?? null,
		slug: host.state.slug || host.name || null,
		schedules,
		...(scheduleError ? { error: scheduleError } : {}),
	});
}

/** Every logical cron job and maintenance schedule on this object. */
export async function readAdminSchedules(
	host: Pick<RuntimeRequestHost, "listSchedules" | "ctx">,
): Promise<AdminScheduleSnapshot[]> {
	const editable = [...(await listEditableCrons(host.ctx.storage)).values()];
	const ids = new Set(editable.map((job) => job.id));
	const native = (await host.listSchedules()).filter(
		(row) => row.callback !== EDITABLE_CRON_CALLBACK && !ids.has(row.id),
	);
	return [...native, ...editable.map(editableScheduleRow)].map(
		scheduleToAdminSchedule,
	);
}
