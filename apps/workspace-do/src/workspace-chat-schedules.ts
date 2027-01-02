import type {
	CreatePersonScheduleResult,
	NewChatSchedule,
	OsChatScheduleChange,
	PersonChatSchedule,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import { ownProviderNeedsPerson } from "@tedix/api-contract/schemas/model-fallback";
import { privateMemoryReader } from "./workspace-private-memory";
import {
	chatSchedules,
	nextChatScheduleRun,
	pastScheduleRuns,
	personTimeZoneKey,
	PRIVATE_TASK_NOTICE,
	readCalendarRepeat,
	scheduleFailureReason,
	scheduleTrialPrefix,
	scheduleTurnPrefix,
	scheduleTurnResults,
	type ChatScheduleRow,
} from "./chat-schedules";
import type { ScheduledChatTask, WorkspaceEnv, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import {
	assertWorkspaceGuestTedi,
	WorkspaceGuestTediDeniedError,
	workspaceSessionAccess,
} from "./session-access";
import type { TurnRow } from "./workspace-chat-rows";
import type { WorkspaceDoHost } from "./workspace-do-host";
import { OwnModelGoneError } from "./own-model-gone";
import { CallNotApplied, unsavableTextError } from "./call-failure";

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	readonly keepaliveMs: number;
	bindScope(scope: WorkspaceScope): void;
	diagnostics(): Partial<WorkspaceLogFields>;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	conversationRow(conversationId: string): unknown;
	conversationTediId(conversationId: string): string | null;
	scheduleAlarm(due: number): Promise<void>;
	sendTurn: WorkspaceDoHost["sendTurn"];
}

/** Reminders and recurring tasks set in a chat: listing, cancelling and delivering them when due. */
export function createWorkspaceChatSchedules(host: Host) {
	async function createPersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		{ conversationId, kind, requestId, timeZone, ...input }: NewChatSchedule,
	): Promise<CreatePersonScheduleResult> {
		host.bindScope(scope);
		const session = { scope, actorId: userId, actorKind: "user", scopes: null };
		const access = await workspaceSessionAccess(host.env, session, true);
		if (access === "unknown")
			throw new Error("Workspace access could not be checked");
		if (access === "denied")
			return { status: "forbidden", message: "You cannot write in this chat." };
		const textError = unsavableTextError([input.text]);
		if (textError) return { status: "invalid", message: textError };

		host.conversationRow(conversationId);
		const tediId = host.conversationTediId(conversationId);
		try {
			await assertWorkspaceGuestTedi(host.env, session, tediId ?? undefined);
			const schedules = chatSchedules(
				host.store,
				{
					turnId: `manual-schedule:${JSON.stringify([conversationId, userId, requestId])}`,
					conversationId,
					actorId: userId,
					tediId: kind === "task" ? tediId : null,
					createdBy: "person",
					timeZone,
				},
				async (dueAt) => {
					await host.scheduleAlarm(dueAt);
					host.conversationRow(conversationId);
				},
			);
			const schedule = await (kind === "reminder"
				? schedules.remind(input)
				: schedules.scheduleTask(input));
			return { status: "created", schedule };
		} catch (error) {
			if (error instanceof WorkspaceGuestTediDeniedError)
				return { status: "forbidden", message: error.message };
			if (error instanceof CallNotApplied)
				return { status: "invalid", message: error.message };
			throw error;
		}
	}

	function listPersonSchedules(
		scope: WorkspaceScope,
		userId: string,
		conversationId?: string,
		recentRunLimit?: number,
	): PersonChatSchedule[] {
		host.bindScope(scope);
		const personZone =
			host.store.get<string>(personTimeZoneKey(userId)) ?? "UTC";
		return host.store
			.exec<
				Pick<
					ChatScheduleRow,
					| "id"
					| "conversation_id"
					| "kind"
					| "text"
					| "repeat_ms"
					| "calendar_repeat"
					| "time_zone"
					| "due_at"
					| "paused"
					| "notify_on_change"
					| "created_by"
					| "tedi_id"
				> & {
					conversation_title: string | null;
					last_fired_at: string | null;
					turn_status: TurnRow["status"] | null;
					finished_at: string | null;
					error: string | null;
					last_turn_id: string | null;
				}
			>(
				`SELECT s.id, s.conversation_id, s.kind, s.text, s.repeat_ms, s.calendar_repeat,
				        s.time_zone, s.due_at, s.paused, s.last_fired_at, s.created_by, s.tedi_id,
				        s.notify_on_change,
				        c.title AS conversation_title,
				        t.status AS turn_status, t.finished_at, t.error, s.last_turn_id
				 FROM chat_schedules s
				 LEFT JOIN conversations c ON c.id = s.conversation_id
				 LEFT JOIN turns t ON t.turn_id = s.last_turn_id AND t.conversation_id = s.conversation_id
				 WHERE s.actor_id = ? ${conversationId === undefined ? "" : "AND s.conversation_id = ?"}
				 ORDER BY s.due_at, s.id`,
				userId,
				...(conversationId === undefined ? [] : [conversationId]),
			)
			.map((row) => ({
				id: row.id,
				conversationId: row.conversation_id,
				conversationTitle: row.conversation_title,
				creator:
					row.created_by === "person"
						? { kind: "person" as const }
						: row.created_by === "agent"
							? { kind: "agent" as const, tediId: row.tedi_id }
							: null,
				repeatMinutes: row.repeat_ms ? row.repeat_ms / 60_000 : null,
				calendarRepeat: readCalendarRepeat(row),
				timeZone: row.time_zone ?? personZone,
				kind: row.kind,
				text: row.text,
				paused: Boolean(row.paused),
				notifyOnlyOnChange: Boolean(row.notify_on_change),
				nextRunAt: new Date(row.due_at).toISOString(),
				lastResult: row.turn_status
					? {
							status: scheduleTurnResults[row.turn_status],
							at: row.finished_at ?? row.last_fired_at,
							...(row.turn_status === "failed" && row.last_turn_id
								? {
										reason: scheduleFailureReason(
											host.store,
											row.conversation_id,
											row.last_turn_id,
											row.error,
										),
									}
								: {}),
						}
					: row.kind === "reminder" && row.last_fired_at
						? { status: "reminder_posted" as const, at: row.last_fired_at }
						: null,
				...(conversationId === undefined && recentRunLimit === undefined
					? {}
					: { pastRuns: pastScheduleRuns(host.store, row, recentRunLimit) }),
			}));
	}

	/** The person changes any schedule of theirs, whichever tedi set it. */
	async function changePersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
		change: OsChatScheduleChange,
	) {
		host.bindScope(scope);
		const find = () =>
			host.store.exec<ChatScheduleRow>(
				"SELECT * FROM chat_schedules WHERE id = ? AND actor_id = ?",
				id,
				userId,
			)[0];
		const row = find();
		if (
			!row ||
			(change.action === "run_now" && row.paused && !change.failedTurnId)
		)
			return { updated: false };
		const schedules = chatSchedules(
			host.store,
			{
				turnId: "",
				conversationId: row.conversation_id,
				actorId: userId,
				tediId: row.tedi_id,
			},
			host.scheduleAlarm,
		);
		try {
			switch (change.action) {
				case "try_once":
					if (!row.paused) return { updated: false };
					await tryOnce(scope, row, change.requestId);
					break;
				case "edit": {
					const { action: _, ...fields } = change;
					await schedules.updateSchedule({ id, ...fields });
					break;
				}
				case "pause":
					await schedules.pauseSchedule({ id });
					break;
				case "resume":
					await schedules.resumeSchedule({ id });
					break;
				case "run_now":
					await schedules.runScheduleNow({
						id,
						failedTurnId: change.failedTurnId,
					});
			}
		} catch (error) {
			// It ran for the last time or was cancelled while this was saved.
			if (!find()) return { updated: false };
			throw error;
		}
		return { updated: true };
	}

	function cancelPersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
	) {
		host.bindScope(scope);
		const [row] = host.store.exec<{ id: string }>(
			"DELETE FROM chat_schedules WHERE id = ? AND actor_id = ? RETURNING id",
			id,
			userId,
		);
		return { removed: Boolean(row) };
	}

	function assertChatTaskPending(
		conversationId: string,
		task: ScheduledChatTask,
	) {
		host.conversationRow(conversationId);
		const trial = task.trialText !== undefined;
		const [row] = host.store.exec<Pick<ChatScheduleRow, "text">>(
			"SELECT text FROM chat_schedules WHERE id = ? AND conversation_id = ? AND due_at = ? AND paused = ?",
			task.id,
			conversationId,
			task.dueAt,
			trial ? 1 : 0,
		);
		if (!row || (trial && row.text !== task.trialText))
			throw new Error(
				trial
					? "This automation changed. Refresh it and try again."
					: "This chat task is no longer scheduled",
			);
	}

	function sendScheduledTask(
		scope: WorkspaceScope,
		row: ChatScheduleRow,
		turnId: string,
		trial = false,
	) {
		return host.sendTurn(
			scope,
			{
				conversationId: row.conversation_id,
				actorId: "workspace_object",
				actorKind: "service",
				turnId,
				text: row.text,
				...(row.tedi_id ? { tediId: row.tedi_id } : {}),
				scheduledTask: {
					personId: row.actor_id,
					...(row.created_by === "person"
						? { personCreated: true as const }
						: {}),
					schedule: {
						id: row.id,
						dueAt: row.due_at,
						...(trial ? { trialText: row.text } : {}),
					},
				},
			},
			`${trial ? "Trial run" : "Scheduled task"}: ${row.text}`,
		);
	}

	async function tryOnce(
		scope: WorkspaceScope,
		row: ChatScheduleRow,
		requestId: string,
	) {
		const session = {
			scope,
			actorId: row.actor_id,
			actorKind: "user" as const,
			scopes: null,
		};
		const access = await workspaceSessionAccess(host.env, session, true);
		if (access === "unknown")
			throw new Error("Workspace access could not be checked. Try again.");
		if (access === "denied")
			throw new CallNotApplied("You cannot write in this chat.");
		const turnId = `${scheduleTrialPrefix(row.id)}${requestId}`;
		if (row.kind === "task") {
			if (privateMemoryReader(host.store, row.conversation_id))
				throw new CallNotApplied(PRIVATE_TASK_NOTICE);
			await assertWorkspaceGuestTedi(
				host.env,
				session,
				row.tedi_id ?? undefined,
			);
			await sendScheduledTask(scope, row, turnId, true);
			return;
		}
		const { conversation_id: conversationId } = row;
		host.ctx.storage.transactionSync(() => {
			assertChatTaskPending(conversationId, {
				id: row.id,
				dueAt: row.due_at,
				trialText: row.text,
			});
			if (host.events.ofTurn(turnId, "reminder.posted").length) return;
			host.events.append(conversationId, {
				type: "reminder.posted",
				turnId,
				text: row.text,
				scheduleId: row.id,
			});
			host.store.run(
				"UPDATE chat_schedules SET last_fired_at = ? WHERE id = ?",
				new Date().toISOString(),
				row.id,
			);
		});
	}

	/** Pausing says it once in the chat, instead of failing at every run. */
	function pauseTask(
		schedule: Pick<
			ChatScheduleRow,
			"id" | "due_at" | "conversation_id" | "text"
		>,
		turnId: string,
		why: string,
	) {
		host.ctx.storage.transactionSync(() => {
			const [paused] = host.store.exec<{ id: string }>(
				"UPDATE chat_schedules SET paused = 1 WHERE id = ? AND due_at = ? AND paused = 0 RETURNING id",
				schedule.id,
				schedule.due_at,
			);
			if (paused)
				host.events.append(schedule.conversation_id, {
					type: "reminder.posted",
					turnId,
					text: `${why} Task: ${schedule.text}`,
				});
		});
	}

	/**
	 * A repeating task whose run failed on the person's own provider in a way
	 * only a person can fix is paused, so the next runs don't fail the same way.
	 */
	function pauseAfterFailure(turnId: string, error: string) {
		if (!ownProviderNeedsPerson(error)) return;
		const [schedule] = host.store.exec<ChatScheduleRow>(
			"SELECT * FROM chat_schedules WHERE last_turn_id = ? AND paused = 0",
			turnId,
		);
		if (schedule)
			pauseTask(
				schedule,
				`${turnId}:paused`,
				"This repeating task is paused, because your own AI provider can’t answer. When that is fixed, turn it on under Automations in Chat details, or ask here to resume it.",
			);
	}

	async function deliverChatSchedules(scope: WorkspaceScope) {
		const now = Date.now();
		const due = host.store.exec<ChatScheduleRow>(
			`SELECT * FROM chat_schedules WHERE due_at <= ? AND paused = 0
			 ORDER BY CASE kind WHEN 'reminder' THEN 0 ELSE 1 END, due_at LIMIT 50`,
			now,
		);
		for (const schedule of due) {
			if (host.store.get(`conversation-transfer:${schedule.conversation_id}`))
				continue;
			const access = await workspaceSessionAccess(
				host.env,
				{
					scope,
					actorId: schedule.actor_id,
					actorKind: "user",
					scopes: null,
				},
				true,
			);
			if (access === "unknown") continue;
			const active = () =>
				host.store.get(`conversation-transfer:${schedule.conversation_id}`)
					? undefined
					: host.store.exec<ChatScheduleRow>(
							"SELECT * FROM chat_schedules WHERE id = ? AND due_at = ? AND paused = 0",
							schedule.id,
							schedule.due_at,
						)[0];
			if (!active()) continue;
			const turnId = `${scheduleTurnPrefix(schedule.id)}${schedule.due_at}`;
			if (
				access === "allowed" &&
				schedule.kind === "task" &&
				privateMemoryReader(host.store, schedule.conversation_id)
			) {
				pauseTask(schedule, turnId, "Task paused. " + PRIVATE_TASK_NOTICE);
				continue;
			}
			if (
				access === "allowed" &&
				schedule.kind === "task" &&
				schedule.tedi_id
			) {
				try {
					await assertWorkspaceGuestTedi(
						host.env,
						{
							scope,
							actorId: schedule.actor_id,
							actorKind: "user",
							scopes: null,
						},
						schedule.tedi_id,
					);
				} catch (error) {
					if (error instanceof WorkspaceGuestTediDeniedError)
						pauseTask(
							schedule,
							turnId,
							"This task didn’t run because its agent is unavailable. When the agent is available again, turn it on under Automations in Chat details, or ask here to resume it.",
						);
					else
						workspaceLog.warn("A scheduled task's tedi could not be checked", {
							event: "workspace.chat_task_deferred",
							error,
							...host.diagnostics(),
						});
					continue;
				}
			}
			if (access === "allowed" && schedule.kind === "task") {
				if (host.runningTurnIn(schedule.conversation_id)) continue;
				try {
					await sendScheduledTask(scope, schedule, turnId);
				} catch (error) {
					if (error instanceof OwnModelGoneError) {
						pauseTask(
							schedule,
							turnId,
							`This task didn’t run and is paused. Tedix did not switch to its own models. ${error.message} Then turn it on under Automations in Chat details, or ask here to resume it.`,
						);
						continue;
					}
					workspaceLog.warn("Scheduled chat task has not started yet", {
						event: "workspace.chat_task_deferred",
						error,
						...host.diagnostics(),
					});
					continue;
				}
			}
			host.ctx.storage.transactionSync(() => {
				const current = active();
				if (!current) return;
				if (access === "allowed" && schedule.kind === "reminder")
					host.events.append(schedule.conversation_id, {
						type: "reminder.posted",
						turnId,
						text: current.text,
						scheduleId: current.id,
					});
				const nextRun =
					access === "allowed"
						? nextChatScheduleRun(current, Date.now())
						: null;
				if (nextRun !== null) {
					host.store.run(
						"UPDATE chat_schedules SET due_at = ?, last_turn_id = ?, last_fired_at = ? WHERE id = ?",
						nextRun,
						schedule.kind === "task" ? turnId : null,
						new Date().toISOString(),
						schedule.id,
					);
				} else {
					host.store.run(
						"DELETE FROM chat_schedules WHERE id = ?",
						schedule.id,
					);
				}
			});
		}
		const [next] = host.store.exec<{ at: number | null }>(
			"SELECT min(due_at) AS at FROM chat_schedules WHERE paused = 0",
		);
		if (next?.at != null)
			await host.scheduleAlarm(
				next.at <= Date.now() ? Date.now() + host.keepaliveMs : next.at,
			);
	}

	return {
		createPersonSchedule,
		listPersonSchedules,
		cancelPersonSchedule,
		changePersonSchedule,
		assertChatTaskPending,
		pauseAfterFailure,
		deliverChatSchedules,
	};
}
