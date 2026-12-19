import { releaseOnExit } from "./rpc-lifetime";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { buildCronGovernanceAnalyticsDataPoint } from "@tedix/api-contract/schemas/cron-governance-analytics";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { ConversationFacet } from "./conversation-facet";
import type { CronFirePayload } from "./cron-schedule";
import { isCronFireExpired } from "./cron-schedule-policy";
import {
	buildCronExecutionStart,
	buildCronPreDispatchFailure,
	buildCronStabilityTimeoutFailure,
	CRON_STABILITY_TIMEOUT_MS,
} from "./cron-execution-stamps";
import {
	deleteEditableCronRevision,
	editableScheduleRow,
	readEditableCron,
	serializeCronChange,
} from "./editable-cron-jobs";
import {
	formatScheduledTaskPrompt,
	type ScheduledTaskRecurrence,
} from "./scheduled-task-prompt";
import { buildRunId, buildWorkflowInstanceId } from "./ledger-turn-identity";
import { workflowDispatchDiagnostics } from "./durable-messages-send";
import {
	cronPacingKey,
	finishCronTask,
	releaseCronTask,
	reserveCronTask,
	type CronPacingState,
} from "./cron-pacing";
import type {
	RuntimeCronHost,
	CronFireOutcome,
	CronFireRow,
} from "./runtime-cron";

/** Name of the daily skill-development cognitive cycle (policy-pack template). */
export const SKILL_DEVELOPMENT_CRON_NAME = "skill-development";

/**
 * Whether a cron fire should also run the deterministic trajectory miner —
 * the WS2 consolidation operator that mines recurring successful tool-call
 * routines from evidence-linked episodes into Skill Workshop draft proposals
 * (`skills.mineCandidates` via the platform client). Keyed on the
 * skill-development template name: the miner is the mechanical companion to
 * that cycle's LLM turn (PMAx — computation separated from interpretation),
 * so it rides the same fire and the same flywheel-health execution stamp.
 */
export function shouldRunTrajectoryMining(
	payload: Pick<CronFirePayload, "name">,
): boolean {
	return (payload?.name ?? "").trim() === SKILL_DEVELOPMENT_CRON_NAME;
}

/** An open run older than this no longer holds back the next fire. */
export const CRON_OPEN_RUN_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * The still-open run of an earlier fire of the same schedule, if any. A run
 * is open while its workflow dispatch record (`wfctx:`) exists; the record is
 * removed when the run ends. `ownInstanceId` is this fire's own instance, so
 * a re-fired alarm does not block itself.
 */
export async function openCronRun(
	storage: Pick<DurableObjectStorage, "list">,
	scheduleId: string,
	ownInstanceId: string,
	nowMs: number,
): Promise<{ workflowInstanceId: string; openForMs: number } | null> {
	const prefix = `wfctx:${buildWorkflowInstanceId(`cron:${scheduleId}:0`).slice(0, -1)}`;
	const records = await storage.list<{ admittedAt?: number }>({ prefix });
	for (const [key, record] of records) {
		const workflowInstanceId = key.slice("wfctx:".length);
		if (workflowInstanceId === ownInstanceId) continue;
		// Only this schedule's fires: the rest of the id is the fire time.
		if (!/^\d+$/.test(key.slice(prefix.length))) continue;
		const openForMs = nowMs - (record?.admittedAt ?? nowMs);
		if (openForMs <= CRON_OPEN_RUN_MAX_AGE_MS)
			return { workflowInstanceId, openForMs };
	}
	return null;
}

async function holdCronFire(
	host: RuntimeCronHost,
	name: string | undefined,
	reason: string,
): Promise<CronFireOutcome> {
	const deferred = { reason, at: Date.now() };
	if (name) {
		try {
			await host.ctx.storage.transaction(async (tx) => {
				const key = cronPacingKey(name);
				const state = (await tx.get<CronPacingState>(key)) ?? {};
				await tx.put(key, { ...state, deferred });
			});
		} catch (error) {
			console.warn("[isolate.cron] unable to persist pacing hold", {
				reason,
				exception: exceptionTopology(error),
			});
		}
	}
	return { status: "held", reason };
}

/**
 * Cron callback — invoked by the SDK alarm when a scheduled job fires (with
 * the job payload and the schedule row). Dispatches onto `CHAT_TURN_WORKFLOW`
 * (durable, eviction-surviving) so the alarm context can return immediately
 * without binding model execution or terminal settlement to the alarm context.
 * Same workflow path as the async-inject (`payload.async===true`) branch.
 * Per-fire `clientRequestId` is keyed by schedule id + scheduled time so each
 * fire is its own run and a re-fired alarm with the same fireKey deduplicates
 * to the same workflow instance. Public because the SDK resolves it by name
 * (`callback: keyof this`).
 */
export async function onCronFire(
	host: RuntimeCronHost,
	payload: CronFirePayload,
	row?: CronFireRow,
): Promise<CronFireOutcome> {
	// Orphaned-DO self-heal (see orphan-schedules.ts). A rebind
	// repoints the tedi's canonical isolate_agent_id to a fresh DO but leaves
	// THIS DO's alarms firing forever. If this DO is no longer the canonical
	// one, cancel its schedules and stop — every zombie self-terminates within
	// one fire cycle. Fully fail-safe: any lookup error, or any ambiguity,
	// falls through to a normal fire, so the guard can only ever stop an
	// orphan, never the live fleet.
	try {
		const cleanup = await host.cleanupOrphanSchedules();
		if (cleanup.orphaned) {
			console.warn(
				`[isolate.cron] orphaned DO self-heal: own=${cleanup.doName} is not the canonical isolate; cancelled ${cleanup.cancelledScheduleIds.length} schedule(s), failed ${cleanup.failedScheduleIds.length}, remaining ${cleanup.remainingScheduleIds.length}; skipping fire`,
			);
			return { status: "skipped", reason: "orphaned_runtime" };
		}
	} catch (err) {
		console.warn("[isolate.cron] canonical custody check failed", {
			exception: exceptionTopology(err),
		});
		throw err;
	}
	await host.ensureIdentity();
	if (row?.id) {
		const current = await readEditableCron(host, row.id);
		if (
			(current || row.editable) &&
			(!current ||
				current.paused ||
				current.revision !== row.editable?.revision)
		) {
			return { status: "skipped", reason: "schedule_changed" };
		}
	}
	const message = payload?.message?.trim();
	if (!message) {
		console.warn("[isolate.cron] fired with empty message; skipping");
		return { status: "skipped", reason: "empty_message" };
	}
	// TTL STOP-CONTRACT (see cron.ts § GOVERNANCE): an expired job cancels
	// itself at fire time instead of running — never silently: a warn line for
	// the human trail plus a queryable cron_governance AE datapoint. Renewal
	// is a named re-add through the cron tool. Fail-soft: enforcement errors
	// fall through to a normal fire (the safe direction — one extra turn).
	try {
		if (isCronFireExpired(payload ?? {}, Date.now())) {
			const editable = row?.editable;
			if (editable) {
				await serializeCronChange(host.ctx.storage, () =>
					deleteEditableCronRevision(host, editable),
				);
			} else if (row?.id) {
				await host.cancelSchedule(row.id).catch(() => {});
			}
			const expiredByMs = Date.now() - (payload?.expiresAtMs ?? Date.now());
			console.warn(
				`[isolate.cron] TTL expired: cancelled job name=${payload?.name ?? "?"} id=${row?.id ?? "?"} expiredBy=${Math.round(expiredByMs / 1000)}s; re-add the job to renew`,
			);
			try {
				host.env.RUNTIME_ANALYTICS?.writeDataPoint(
					buildCronGovernanceAnalyticsDataPoint({
						action: "expired_cancelled",
						tediId: host.state.tediId ?? "",
						jobName: payload?.name ?? "",
						scheduleId: row?.id ?? "",
						expiredByMs,
					}),
				);
			} catch {
				/* AE write is best-effort */
			}
			return { status: "skipped", reason: "expired" };
		}
	} catch (err) {
		console.warn("[isolate.cron] TTL check failed (firing normally)", {
			exception: exceptionTopology(err),
		});
	}
	const sessionKey = payload?.sessionKey || DEFAULT_SESSION_KEY;
	const fireKey = `cron:${row?.id ?? payload?.name ?? "job"}:${row?.time ?? Date.now()}`;
	// Workflow instance IDs reject colons. Use the same deterministic ID as
	// the inject and cancel paths so a retry refers to the same workflow.
	const workflowInstanceId = buildWorkflowInstanceId(fireKey);
	// Platform templates retain their schedule-ID guard. Tool-created tasks
	// use durable named-task pacing below.
	if (row?.id && (payload.source !== "tool" || row.editable)) {
		try {
			const open = await openCronRun(
				host.ctx.storage,
				row.id,
				workflowInstanceId,
				Date.now(),
			);
			if (open) {
				console.warn(
					`[isolate.cron] previous run still open; skipping fire name=${payload?.name ?? "?"} id=${row.id} open=${open.workflowInstanceId} openFor=${Math.round(open.openForMs / 1000)}s`,
				);
				return { status: "skipped", reason: "previous_run_open" };
			}
		} catch (err) {
			console.warn("[isolate.cron] open-run check failed (firing normally)", {
				exception: exceptionTopology(err),
			});
		}
	}
	const { tediId, slug } = host.state;
	const runId = buildRunId(tediId, fireKey, "cron");
	// A billing-policy denial (credits used up, inactive subscription) pauses
	// scheduled fires instead of starting turns that fail the same way. Skip
	// before opening a run or execution stamp; the Agents-SDK schedule remains
	// installed and resumes automatically.
	try {
		const suppression = await host.cronBudgetSuppression();
		if (suppression) {
			const resumesAt = new Date(suppression.resetAtMs).toISOString();
			console.warn(
				`[isolate.cron] billing-suppressed fire name=${payload?.name ?? "?"} id=${row?.id ?? "?"} resumes=${resumesAt}`,
			);
			try {
				host.env.RUNTIME_ANALYTICS?.writeDataPoint(
					buildCronGovernanceAnalyticsDataPoint({
						action: "budget_suppressed",
						tediId: tediId ?? "",
						jobName: payload?.name ?? "",
						scheduleId: row?.id ?? "",
						suppressedForMs: Math.max(0, suppression.resetAtMs - Date.now()),
					}),
				);
			} catch {
				/* AE write is best-effort */
			}
			return {
				status: "suppressed",
				fireKey,
				reason: suppression.reason,
				resumesAt,
			};
		}
	} catch (err) {
		// Provider admission against the credit pool still fails closed. Let one
		// turn reach it rather than silently disabling valid scheduled work.
		console.warn(
			"[isolate.cron] cron suppression check failed (falling through to provider admission)",
			{ exception: exceptionTopology(err) },
		);
	}
	let pacing = payload.pacing;
	if (payload.source === "tool" && !pacing) {
		try {
			const schedule = row?.id ? await host.getScheduleById(row.id) : null;
			if (!schedule)
				return holdCronFire(host, payload.name, "recurrence_unknown");
			if (schedule.type === "interval" && schedule.intervalSeconds)
				pacing = { everyMs: schedule.intervalSeconds * 1000 };
			else if (schedule.type === "cron" && schedule.cron)
				pacing = { expr: schedule.cron };
			else if (schedule.type === "scheduled" || schedule.type === "delayed")
				pacing = { everyMs: 0 };
			else return holdCronFire(host, payload.name, "recurrence_unknown");
		} catch {
			return holdCronFire(host, payload.name, "recurrence_unknown");
		}
	}
	if (payload.source === "tool" && !payload.name)
		return holdCronFire(host, payload.name, "task_identity_unknown");
	const pacedName =
		payload.source === "tool" && pacing ? payload.name : undefined;
	if (pacing && pacedName) {
		try {
			const deferred = await reserveCronTask(host.ctx.storage, {
				name: pacedName,
				schedule: pacing,
				fireKey,
				workflowId: workflowInstanceId,
				now: Date.now(),
				// Manual fires use milliseconds; SDK alarm rows use seconds.
				scheduledFor:
					row?.time === undefined
						? undefined
						: row.time < 1e12
							? row.time * 1000
							: row.time,
			});
			if (deferred)
				return {
					status: "held",
					reason: deferred.reason,
					eligibleAt: deferred.eligibleAt,
				};
		} catch (error) {
			console.warn("[isolate.cron] pacing state unknown; holding fire", {
				exception: exceptionTopology(error),
			});
			return holdCronFire(host, pacedName, "pacing_state_unknown");
		}
	}
	let dispatchAttempted = false;
	try {
		await host.acceptRuntimeTurn(runId, sessionKey, {
			kind: "cron",
			payload,
			schedule: row,
		});
		const userTs = Date.now();
		// Stamp the fire before the stability gate: a named alarm that woke but
		// could not enter a turn is a real failed execution, not "never executed".
		const cronStamp = buildCronExecutionStart(
			payload ?? {},
			fireKey,
			runId,
			userTs,
		);
		if (cronStamp) await host.stampCronExecution(cronStamp);
		let stable: boolean;
		try {
			const facet = await host.subAgent(
				ConversationFacet,
				sessionKey.replace(/[^a-zA-Z0-9_-]/g, "_"),
			);
			using _facet = releaseOnExit(facet);
			stable = await facet.waitUntilStable({
				timeout: CRON_STABILITY_TIMEOUT_MS,
			});
		} catch (error) {
			if (cronStamp) {
				await host.stampCronExecution(
					buildCronPreDispatchFailure(
						cronStamp,
						Date.now(),
						"stability_error",
						error,
					),
				);
			}
			throw error;
		}
		if (!stable) {
			if (cronStamp) {
				await host.stampCronExecution(
					buildCronStabilityTimeoutFailure(cronStamp, Date.now()),
				);
			}
			console.warn(
				`[isolate.cron] conversation not stable; skipping scheduled turn fire=${fireKey}`,
			);
			if (pacedName) {
				await finishCronTask(
					host.ctx.storage,
					pacedName,
					workflowInstanceId,
					Date.now(),
				);
			}
			return { status: "skipped", reason: "conversation_unstable" };
		}
		const conversationId = buildTediConversationId({
			tediRef: slug || tediId,
			sessionKey,
		});
		// CANONICAL SCHEDULED-TURN ENVELOPE (scheduled-task-prompt.ts). The stored
		// authored prompt stays verbatim on the schedule row; the identity,
		// recurrence, intended-vs-actual occurrence, and the autonomous notice are
		// composed here at dispatch. Without the notice a scheduled turn answers as
		// if a human were reading — asking a question nobody will answer, or
		// apologizing instead of doing tool work — which is exactly the false
		// negative `cron-turn-outcome.ts` has to reclassify downstream.
		// Fail-soft: recurrence lookup never blocks a fire.
		let recurrence: ScheduledTaskRecurrence = { type: "one-off" };
		try {
			const schedule = row?.editable
				? editableScheduleRow(row.editable)
				: row?.id
					? await host.getScheduleById(row.id)
					: null;
			if (schedule?.type === "cron" && typeof schedule.cron === "string") {
				recurrence = {
					type: "cron",
					expr: schedule.cron,
					tz:
						row?.editable?.schedule.kind === "cron"
							? row.editable.schedule.tz
							: undefined,
				};
			} else if (
				schedule?.type === "interval" &&
				typeof schedule.intervalSeconds === "number"
			) {
				recurrence = {
					type: "every",
					everyMs: schedule.intervalSeconds * 1000,
				};
			}
		} catch (err) {
			console.warn(
				"[isolate.cron] recurrence lookup failed; enveloping as one-off",
				{ exception: exceptionTopology(err) },
			);
		}
		const envelopedMessage = formatScheduledTaskPrompt({
			name: payload?.name ?? null,
			prompt: message,
			scheduledForMs:
				typeof row?.time === "number"
					? row.time < 1e12
						? row.time * 1000
						: row.time
					: null,
			currentTimeMs: userTs,
			recurrence,
		});
		// Durable execution stamp (flywheel cron-health ledger): open a `running`
		// row for every NAMED fire before dispatch. The terminal hooks
		// (onWorkflowComplete / mirrorWorkflowFailure) seal it success/failure via
		// the cron ctx persisted on the workflow dispatch record. Fail-soft: a
		// stamp outage never blocks the fire.
		const dispatchContextRecorded = await host.recordWorkflowDispatch(
			workflowInstanceId,
			{
				runId,
				sessionKey,
				userText: envelopedMessage,
				userTs,
				...(cronStamp
					? {
							cron: {
								name: cronStamp.cronName,
								fireKey,
								startedAtIso: cronStamp.startedAt,
							},
						}
					: {}),
			},
		);
		if (!dispatchContextRecorded) {
			const error = new Error(
				`workflow dispatch context could not be recorded for ${workflowInstanceId}`,
			);
			if (cronStamp) {
				await host.stampCronExecution(
					buildCronPreDispatchFailure(
						cronStamp,
						Date.now(),
						"dispatch_context_error",
						error,
					),
				);
			}
			// Do not launch an untrackable workflow: without persisted dispatch
			// context neither its run nor its cron execution can be sealed later.
			throw error;
		}
		try {
			dispatchAttempted = true;
			await host.dispatchAdmittedChatWorkflow(
				"CHAT_TURN_WORKFLOW",
				{
					agentName: host.name,
					sessionKey,
					userText: envelopedMessage,
					userTs,
					conversationId,
					runId,
					clientRequestId: fireKey,
					// This message was loaded from the authenticated persisted schedule,
					// not supplied by the current MCP caller.
					trustedInstructionOrigin: "cron",
				},
				{ id: workflowInstanceId, agentBinding: "TEDI_AGENT" },
			);
		} catch (e) {
			// Dispatch may have reached the provider before throwing. Retain the
			// paced reservation and context for the native status reconciler.
			if (!pacedName) await host.clearWorkflowDispatch(workflowInstanceId);
			if (cronStamp) {
				await host.stampCronExecution(
					buildCronPreDispatchFailure(
						cronStamp,
						Date.now(),
						"workflow_dispatch_error",
						e,
					),
				);
			}
			console.error(`[isolate.cron] workflow dispatch failed fire=${fireKey}`, {
				exception: exceptionTopology(e),
				...workflowDispatchDiagnostics(e),
			});
			// Re-throw so the SDK alarm retries this fire (schedule maxAttempts).
			throw e;
		}
		// WS2 trajectory mining: the skill-development cycle carries a mechanical
		// consolidation operator alongside its LLM turn — deterministic mining of
		// recurring successful tool-call routines (evidence-linked rationale
		// episodes) into draft Skill Workshop proposals via
		// `skills.mineCandidates`. Runs AFTER the turn workflow dispatches so a
		// slow mine never delays the cycle; fail-soft — mining problems never
		// fail the fire.
		if (shouldRunTrajectoryMining(payload ?? {})) {
			try {
				const platform = await host.getPlatformClient();
				if (platform) {
					const mined = await platform.mineSkillCandidates({});
					console.log(
						`[isolate.cron] trajectory mining: episodes=${mined.episodesExamined} runs=${mined.runsExamined} patterns=${mined.patterns.length} proposed=${mined.proposed.length} skipped=${mined.skipped.length}`,
					);
				}
			} catch (err) {
				console.warn(
					"[isolate.cron] trajectory mining failed (fire unaffected)",
					{ exception: exceptionTopology(err) },
				);
			}
		}
		return {
			status: "dispatched",
			fireKey,
			runId,
			workflowId: workflowInstanceId,
		};
	} catch (error) {
		if (pacedName && !dispatchAttempted) {
			await releaseCronTask(host.ctx.storage, pacedName, workflowInstanceId);
		}
		throw error;
	}
}

/**
 * Fail-soft write of a cron execution stamp to the durable
 * `tedi_cron_executions` ledger (via apps/api). The ledger is evidence, not
 * control flow: a failed stamp is logged and the fire proceeds.
 */
export async function stampCronExecution(
	host: RuntimeCronHost,
	stamp: {
		phase: "started" | "finished";
		fireKey: string;
		cronName: string;
		runId?: string;
		startedAt: string;
		finishedAt?: string;
		status?: "success" | "failure";
		transitions?: Record<string, unknown>;
		error?: string;
	},
): Promise<void> {
	try {
		const platform = await host.getPlatformClient();
		if (!platform) {
			console.warn(
				`[isolate.cron] no platform client; execution stamp skipped name=${stamp.cronName} phase=${stamp.phase}`,
			);
			return;
		}
		await platform.recordCronExecution(stamp);
	} catch (err) {
		console.warn(
			`[isolate.cron] execution stamp failed name=${stamp.cronName} phase=${stamp.phase}`,
			{ exception: exceptionTopology(err) },
		);
	}
}
