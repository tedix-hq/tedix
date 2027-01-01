import {
	EDITABLE_CRON_CALLBACK,
	editableScheduleRow,
	listEditableCrons,
} from "./editable-cron-jobs";
import { cronToolInput } from "./cron-tool-input";
import { CRON_EXPIRY_CALLBACK } from "./cron-expiry";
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
	if (url.pathname === "/__admin/schedules/offboarding") {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		const input = host.unknownRecord(await request.json().catch(() => null));
		const authorizing = input?.action === "authorize";
		if (
			typeof input?.id !== "string" ||
			!input.id ||
			typeof input.expectedScheduledBy !== "string" ||
			!input.expectedScheduledBy ||
			(!authorizing && input.action !== "pause") ||
			(authorizing &&
				(typeof input.scheduledBy !== "string" ||
					!input.scheduledBy ||
					input.scheduledBy === input.expectedScheduledBy ||
					typeof input.instructions !== "string" ||
					!input.instructions.trim() ||
					input.instructions.length > 16_000))
		)
			return Response.json({ ok: false }, { status: 400 });

		const result = host.unknownRecord(
			await host.cronTool(
				authorizing
					? {
							action: "edit",
							id: input.id,
							job: {
								message: input.instructions as string,
								sessionTarget: `agent:main:schedule-handover-${crypto.randomUUID()}`,
							},
						}
					: { action: "pause", id: input.id },
				undefined,
				authorizing ? (input.scheduledBy as string) : undefined,
				input.expectedScheduledBy,
			),
		);
		if (result?.ok !== true)
			return Response.json({ ok: false }, { status: 409 });
		const job = host.unknownRecord(result.job);
		return Response.json({
			ok: true,
			paused: job?.paused === true,
			nextRunAt:
				typeof job?.nextRunIso === "string" &&
				(typeof job.expiresAt !== "string" || job.nextRunIso < job.expiresAt) &&
				job.paused !== true
					? job.nextRunIso
					: null,
		});
	}

	const cancel = url.pathname === "/__admin/schedules/cancel";
	if (cancel || url.pathname === "/__admin/schedules/control") {
		if (request.method !== "POST")
			return new Response("Method Not Allowed", { status: 405 });
		const input = host.unknownRecord(await request.json().catch(() => null));
		const action = cancel
			? "remove"
			: input?.action === "run_now"
				? "run"
				: input?.action;
		if (
			typeof input?.id !== "string" ||
			typeof input.userId !== "string" ||
			typeof input.ownsTedi !== "boolean" ||
			(!(cancel && action === "remove") &&
				action !== "pause" &&
				action !== "resume" &&
				action !== "run")
		)
			return Response.json(
				{ error: "Invalid schedule request" },
				{ status: 400 },
			);
		const schedule = (await readAdminSchedules(host)).find(
			(item) => item.id === input.id,
		);
		if (
			!schedule ||
			schedule.callback !== "onCronFire" ||
			schedule.source === "template"
		)
			return Response.json({ removed: false }, { status: 404 });
		const guest = schedule.sessionTarget?.startsWith("workspace-reminder:");
		const ownsGuest = schedule.guestReminder?.userId === input.userId;
		if (
			(guest ? !ownsGuest : !input.ownsTedi) ||
			(!cancel && (guest || schedule.guestReminder))
		)
			return Response.json({ removed: false }, { status: 404 });
		const result = host.unknownRecord(
			await host.cronTool({ action, id: schedule.id }),
		);
		if (result?.protected)
			return Response.json({ removed: false }, { status: 409 });
		if (cancel) return Response.json({ removed: result?.removed === true });
		const outcome = host.unknownRecord(result?.outcome);
		if (action === "run" && result?.ok && outcome?.status !== "dispatched") {
			return Response.json({
				ok: false,
				error: "The scheduler did not start a run.",
			});
		}
		return Response.json({
			ok: result?.ok === true,
			...(typeof result?.error === "string" ? { error: result.error } : {}),
		});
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
			action: update ? (body?.keepGoing === true ? "renew" : "edit") : "add",
			...(update ? { id } : {}),
			job:
				update && session
					? { ...job, sessionTarget: session }
					: (job ?? undefined),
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
			const schedule = (await readAdminSchedules(host)).find(
				(item) => item.id === id,
			);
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
		(row) =>
			row.callback !== EDITABLE_CRON_CALLBACK &&
			row.callback !== CRON_EXPIRY_CALLBACK &&
			!ids.has(row.id),
	);
	return [...native, ...editable.map(editableScheduleRow)].map(
		scheduleToAdminSchedule,
	);
}
