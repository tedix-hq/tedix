import {
	type CronFirePayload,
	resolveCronSessionKey,
	type ScheduleLike,
	scheduleToCronJob,
} from "./cron-schedule";
import {
	cronScheduleCeilingError,
	resolveCronExpiry,
} from "./cron-schedule-policy";
import {
	cronSchedulesSupersededByName,
	conversationalScheduleCreationReceipt,
	writeConversationalSchedule,
} from "./conversational-cron-schedule";
import {
	adoptCronSchedule,
	deleteEditableCron,
	editableCronReceipt,
	editableScheduleRow,
	type EditableCronJob,
	nextEditableCronTime,
	readEditableCron,
	saveEditableCron,
	serializeCronChange,
} from "./editable-cron-jobs";
import type { CronToolInput } from "./cron-tool-input";
import { cronPacingKey, type CronPacingState } from "./cron-pacing";
import type { RuntimeCronHost } from "./runtime-cron";
import { cronInventory, changeEditableCron } from "./editable-crons";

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
			return cronTool(host, input, sessionKey, reminder);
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

export async function cronTool(
	host: RuntimeCronHost,
	input: CronToolInput,
	boundSessionKey?: string,
	guestReminder?: CronFirePayload["guestReminder"],
): Promise<unknown> {
	if (
		input.action === "run" ||
		input.action === "list" ||
		input.action === "status"
	) {
		return executeCronTool(host, input, boundSessionKey);
	}
	return serializeCronChange(host.ctx.storage, () =>
		executeCronTool(host, input, boundSessionKey, undefined, guestReminder),
	);
}

async function executeCronTool(
	host: RuntimeCronHost,
	input: CronToolInput,
	boundSessionKey?: string,
	canRemove?: (row: ScheduleLike | null | undefined) => boolean,
	guestReminder?: CronFirePayload["guestReminder"],
): Promise<unknown> {
	switch (input.action) {
		case "list":
		case "status": {
			const { native, editable } = await cronInventory(host);
			const jobs: Record<string, unknown>[] = [
				...native.map(scheduleToCronJob),
				...editable.map(editableCronReceipt),
			];
			for (const job of jobs) {
				if (job.source === "tool" && typeof job.name === "string") {
					job.pacing = await host.ctx.storage
						.get<CronPacingState>(cronPacingKey(job.name))
						.catch(() => ({
							deferred: { reason: "pacing_state_unknown", at: Date.now() },
						}));
				}
			}
			return input.action === "status"
				? { ok: true, count: jobs.length, jobs }
				: { ok: true, jobs };
		}
		case "add": {
			const job = input.job;
			const sched = job?.schedule;
			if (!sched?.kind) {
				return {
					ok: false,
					error: "job.schedule.kind (at|every|cron) is required for add",
				};
			}
			const message = (
				job?.message ??
				job?.payload?.message ??
				job?.payload?.text ??
				""
			).trim();
			if (!message) {
				return {
					ok: false,
					error:
						"a message is required for add (job.message, or job.payload.message/text)",
				};
			}
			// CEILINGS (see cron.ts): every fire runs a full agent turn, and this
			// tool is reachable from the tedi's own in-turn tool selection — so an
			// unbounded interval or an unbounded job count is unbounded spend.
			// Checked against REAL schedule state, before anything is created.
			const sessionKey = resolveCronSessionKey(
				job?.sessionTarget ?? job?.session,
				boundSessionKey,
			);
			const name = job?.name?.trim() || `cron-${host.state.tediId || "tedi"}`;
			// Idempotent by name (see cronSchedulesSupersededByName): re-adding an
			// existing name REPLACES it rather than accumulating a duplicate,
			// bringing `add` to parity with the reconcile path. Superseded jobs are
			// retired after replacement creation, so they must NOT count toward the
			// ceiling.
			if (sched.tz !== undefined && sched.kind !== "cron") {
				return { ok: false, error: "schedule.tz requires kind=cron" };
			}
			const { native, editable } = await cronInventory(host);
			const allSchedules = [...native, ...editable.map(editableScheduleRow)];
			// PROTECTION (config-driven, policy pack): a protected name can be
			// neither replaced (add-upsert) nor removed from the agent tool.
			const protectionError = await host.cronProtectionError(name, "replace");
			if (protectionError) return { ok: false, error: protectionError };
			// TTL stop-contract: recurring tool-added jobs always expire; renewal
			// is re-adding the same name (this very upsert path).
			const expiry = resolveCronExpiry(sched.kind, job?.expiresAt, Date.now());
			if ("error" in expiry) return { ok: false, error: expiry.error };
			const supersededIds = cronSchedulesSupersededByName(name, allSchedules);
			const existingJobCount = allSchedules.length - supersededIds.length;
			const ceilingError = cronScheduleCeilingError(
				{ kind: sched.kind, everyMs: sched.everyMs, expr: sched.expr },
				existingJobCount,
				host.state.budgets?.maxCronJobs,
			);
			if (ceilingError) {
				return { ok: false, error: ceilingError };
			}
			const payload: CronFirePayload = {
				message,
				name,
				sessionKey,
				expiresAtMs: expiry.expiresAtMs,
				source: "tool",
				...(guestReminder ? { guestReminder } : {}),
				pacing:
					sched.kind === "every" && sched.everyMs
						? { everyMs: Math.max(1, Math.round(sched.everyMs / 1000)) * 1000 }
						: sched.kind === "cron" && sched.expr
							? { expr: sched.expr }
							: { everyMs: 0 },
			};
			try {
				let saved: EditableCronJob | undefined;
				let spec:
					| { kind: "at"; at: Date }
					| { kind: "every"; everySeconds: number }
					| { kind: "cron"; expr: string };
				if (sched.kind === "at") {
					if (!sched.at) {
						return {
							ok: false,
							error: "schedule.at (ISO-8601 timestamp) is required for kind=at",
						};
					}
					const when = new Date(sched.at);
					if (Number.isNaN(when.getTime())) {
						return {
							ok: false,
							error: `schedule.at is not a valid ISO-8601 timestamp: ${sched.at}`,
						};
					}
					spec = { kind: "at", at: when };
				} else if (sched.kind === "every") {
					if (!sched.everyMs || sched.everyMs <= 0) {
						return {
							ok: false,
							error: "schedule.everyMs (> 0) is required for kind=every",
						};
					}
					// SDK interval granularity is whole seconds; clamp to ≥1s.
					spec = {
						kind: "every",
						everySeconds: Math.max(1, Math.round(sched.everyMs / 1000)),
					};
				} else {
					if (!sched.expr) {
						return {
							ok: false,
							error:
								"schedule.expr (cron expression) is required for kind=cron",
						};
					}
					spec = { kind: "cron", expr: sched.expr };
				}
				const write = await writeConversationalSchedule(
					{ spec, payload, supersededIds },
					{
						cancel: async (id) => {
							const prior = editable.find((job) => job.id === id);
							if (!prior) return host.cancelSchedule(id);
							await deleteEditableCron(host, prior);
							return true;
						},
						create: async (target, value, options) => {
							if (target.kind === "cron" && sched.tz !== undefined) {
								const schedule = {
									kind: "cron",
									expr: target.expr,
									tz: sched.tz,
								} as const;
								saved = await saveEditableCron(
									host,
									{
										id: crypto.randomUUID(),
										revision: crypto.randomUUID(),
										schedule,
										payload: {
											...value,
											pacing: { expr: target.expr, tz: sched.tz },
										},
										paused: false,
									},
									nextEditableCronTime(schedule, Date.now()),
								);
								return saved;
							}
							if (target.kind === "at")
								return host.schedule(
									target.at,
									"onCronFire",
									value,
									options.fresh ? { idempotent: false } : undefined,
								);
							if (target.kind === "every")
								return host.scheduleEvery(
									target.everySeconds,
									"onCronFire",
									value,
									options.fresh ? { _idempotent: false } : undefined,
								);
							return host.schedule(
								target.expr,
								"onCronFire",
								value,
								options.fresh ? { idempotent: false } : undefined,
							);
						},
					},
				);
				const created = write.created;
				const full = saved ? null : await host.getScheduleById(created.id);
				return conversationalScheduleCreationReceipt(
					write,
					saved
						? editableCronReceipt(saved)
						: full
							? scheduleToCronJob(full)
							: { id: created.id, name, sessionTarget: sessionKey },
					sessionKey,
				);
			} catch (err) {
				return {
					ok: false,
					error: `failed to schedule cron job: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
		}
		case "edit":
		case "update":
		case "pause":
		case "resume":
		case "remove":
		case "run": {
			const action = input.action === "update" ? "edit" : input.action;
			const id = (input.id ?? input.jobId ?? "").trim();
			if (!id) {
				return { ok: false, error: `id (or jobId) is required for ${action}` };
			}
			const editable = await readEditableCron(host, id);
			const row = editable
				? editableScheduleRow(editable)
				: await host.getScheduleById(id);
			if (canRemove && !canRemove(row))
				return {
					ok: false,
					error: "No active reminder with that ID in this chat.",
				};
			if (row?.callback !== "onCronFire") {
				return { ok: false, error: `no cron job with id ${id}` };
			}
			const payload = row.payload as CronFirePayload;
			if (action === "run") {
				if (editable?.paused)
					return { ok: false, error: `cron job ${id} is paused` };
				const outcome = await host.onCronFire(payload, {
					id,
					time: Date.now(),
					editable,
				});
				return { ok: true, fired: id, outcome };
			}
			const protectionError = await host.cronProtectionError(
				payload?.name,
				action === "remove" ? "remove" : "replace",
			);
			if (protectionError)
				return { ok: false, error: protectionError, protected: true };
			if (action === "remove") {
				if (editable) {
					await deleteEditableCron(host, editable);
					return { ok: true, removed: true, id };
				}
				const removed = await host.cancelSchedule(id);
				return {
					ok: removed,
					removed,
					id,
					...(!removed
						? { error: "The scheduled job is no longer active." }
						: {}),
				};
			}
			if (payload.source === "template") {
				return {
					ok: false,
					error: "Policy-managed jobs must be changed in their policy pack.",
				};
			}
			try {
				const previous = editable ?? adoptCronSchedule(row);
				const job = await changeEditableCron(
					host,
					previous,
					action,
					action === "edit" ? input.job : undefined,
					boundSessionKey,
				);
				return { ok: true, job: editableCronReceipt(job) };
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		}
		default:
			return { ok: false, error: `unsupported cron action: ${input.action}` };
	}
}
