import { releaseOnExit } from "./rpc-lifetime";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { readRuntimeReplicaFirst } from "./runtime-core-store";
import { serializeException } from "@tedix/worker-kit/logger";
import type { ChatTurnParams } from "./chat-turn-input";
import { buildCronGovernanceAnalyticsDataPoint } from "@tedix/api-contract/schemas/mcp-analytics";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import type { HttpPlatformClient } from "./brain/platform-client";
import {
	getTediRuntimeCanonicalIsolateId,
	getTediRuntimePolicy,
} from "@tedix/db/queries/tedi-runtime-bootstrap";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import { ConversationFacet } from "./conversation-facet";
import {
	applyCronReconcileActions,
	applyTediCronPolicyOverrides,
	buildCronExecutionStart,
	buildCronPreDispatchFailure,
	buildCronStabilityTimeoutFailure,
	type CronFirePayload,
	type CronTemplateLike,
	cronScheduleCeilingError,
	cronSchedulesSupersededByName,
	conversationalScheduleCreationReceipt,
	isCronFireExpired,
	isOrphanedIsolateDo,
	planCronReconcile,
	protectedCronNameError,
	resolveCronExpiry,
	resolveCronSessionKey,
	type ScheduleLike,
	scheduleToCronJob,
	shouldRunTrajectoryMining,
	writeConversationalSchedule,
} from "./cron";
import {
	adoptCronSchedule,
	deleteEditableCron,
	deleteEditableCronRevision,
	editableCronReceipt,
	editableScheduleRow,
	type EditableCronJob,
	type EditableCronSchedule,
	type EditableCronWake,
	listEditableCrons,
	nextEditableCronTime,
	prepareEditableCronWake,
	readEditableCron,
	saveEditableCron,
	serializeCronChange,
} from "./editable-cron-jobs";
import { type CronBudgetSuppression } from "./cron-budget-control";
import {
	formatScheduledTaskPrompt,
	type ScheduledTaskRecurrence,
} from "./scheduled-task-prompt";
import { type FacetWorkflowTurnInput } from "./delegated-work-lease";
import { buildRunId, buildWorkflowInstanceId } from "./ledger-mirror";
import type { CronToolInput } from "./cron-tool-input";
import { type WorkflowDispatchContext } from "./workflow-start-watchdog";
import type { AgentTediDO } from "./do";
import type { State } from "./runtime-state";
import {
	cronPacingKey,
	finishCronTask,
	reserveCronTask,
	type CronPacingState,
} from "./cron-pacing";

export type CronFireOutcome =
	| {
			status: "dispatched";
			fireKey: string;
			runId: string;
			workflowId: string;
	  }
	| {
			status: "suppressed";
			fireKey: string;
			reason: string;
			resumesAt: string;
	  }
	| {
			status: "skipped";
			reason:
				| "empty_message"
				| "expired"
				| "orphaned_runtime"
				| "conversation_unstable"
				| "previous_run_open"
				| "schedule_changed";
	  }
	| {
			status: "held";
			reason: string;
			eligibleAt?: number;
	  };

export type PolicyCronReconcileReceipt = {
	ok: boolean;
	forceUpdate: boolean;
	templateCount: number;
	existingCount: number;
	plannedCount: number;
	appliedCount: number;
	actions: Array<{ op: "add" | "update" | "remove"; name: string }>;
	errors: string[];
};

export interface RuntimeCronHost {
	cronReconcileDone: boolean;
	state: State;
	reconcilePolicyPackCrons: (options?: {
		forceUpdate?: boolean;
	}) => Promise<PolicyCronReconcileReceipt>;
	env: Cloudflare.Env;
	cronReconcileQueue: Promise<void>;
	reconcilePolicyPackCronsNow: (options?: {
		forceUpdate?: boolean;
	}) => Promise<PolicyCronReconcileReceipt>;
	loadPolicyPackCronTemplates: (
		tediId: string,
	) => Promise<
		| { ok: true; templates: CronTemplateLike[] }
		| { ok: false; templates: CronTemplateLike[]; error: string }
	>;
	listSchedules: AgentTediDO["listSchedules"];
	cancelSchedule: AgentTediDO["cancelSchedule"];
	schedule: AgentTediDO["schedule"];
	cronProtectionError: (
		name: string | null | undefined,
		action: "remove" | "replace",
	) => Promise<string | null>;
	scheduleEvery: AgentTediDO["scheduleEvery"];
	getScheduleById: AgentTediDO["getScheduleById"];
	onCronFire: (
		payload: CronFirePayload,
		row?: CronFireRow,
	) => Promise<CronFireOutcome>;
	name: string;
	ctx: DurableObjectState<{}>;
	durableObjectReference: () => string;
	isOrphanedIsolateForCron: () => Promise<boolean>;
	confirmLegacyOrphanScheduleRemoval: (
		scheduleIds: string[],
	) => Promise<string[]>;
	cleanupOrphanSchedules: (input?: { expectedSlugs?: string[] }) => Promise<{
		doName: string;
		tediId: string;
		slug: string;
		orphaned: boolean;
		skippedReason?: "identity_missing" | "slug_mismatch";
		cancelledScheduleIds: string[];
		failedScheduleIds: string[];
		remainingScheduleIds: string[];
	}>;
	ensureIdentity: (hints?: {
		slug?: string;
		tediId?: string;
		orgId?: string;
		authSubject?: string;
	}) => Promise<void>;
	acceptRuntimeTurn: (
		runId: string,
		sessionKey: string,
		input: unknown,
		reuseAccepted?: boolean,
	) => Promise<void>;
	cronBudgetSuppression: () => Promise<CronBudgetSuppression | null>;
	stampCronExecution: (stamp: {
		phase: "started" | "finished";
		fireKey: string;
		cronName: string;
		runId?: string;
		startedAt: string;
		finishedAt?: string;
		status?: "success" | "failure";
		transitions?: Record<string, unknown>;
		error?: string;
	}) => Promise<void>;
	subAgent: AgentTediDO["subAgent"];
	recordWorkflowDispatch: (
		workflowInstanceId: string,
		ctx: {
			runId: string;
			traceId?: string;
			sessionKey: string;
			userText: string;
			userTs: number;
			workItemId?: string;
			cron?: WorkflowDispatchContext["cron"];
		},
	) => Promise<boolean>;
	dispatchAdmittedChatWorkflow: (
		binding: "CHAT_TURN_WORKFLOW",
		params: ChatTurnParams & Pick<FacetWorkflowTurnInput, "operatorConsent">,
		options: { id: string; agentBinding: "TEDI_AGENT" },
	) => Promise<void>;
	clearWorkflowDispatch: (
		workflowInstanceId: string,
		imageCleanup?: "terminal" | "cancelled",
	) => Promise<void>;
	getPlatformClient: () => Promise<HttpPlatformClient | null>;
	identityValue: (value: string | null | undefined) => string | undefined;
}

/**
 * Trigger policy-pack cron reconciliation off the hot path, once successfully
 * per DO instance. A failed pass leaves the next call able to retry.
 */
export function maybeReconcileCrons(host: RuntimeCronHost): void {
	if (host.cronReconcileDone) return;
	if (!host.identityValue(host.state.tediId)) return;
	host.cronReconcileDone = true;
	void host.reconcilePolicyPackCrons().then(
		(receipt) => {
			if (!receipt.ok) host.cronReconcileDone = false;
		},
		() => {
			host.cronReconcileDone = false;
		},
	);
}

/**
 * Load this tedi's policy-pack `cronPolicy.cronTemplates` from D1 (the
 * canonical source). Fail-soft: any missing pack / parse error returns `[]`.
 * Single indexed join, read-only — no network, no hot-path risk.
 */
export async function loadPolicyPackCronTemplates(
	host: RuntimeCronHost,
	tediId: string,
): Promise<
	| { ok: true; templates: CronTemplateLike[] }
	| { ok: false; templates: CronTemplateLike[]; error: string }
> {
	try {
		const row = await getTediRuntimePolicy(coreQueryDb(host.env), tediId);
		const def = row?.definition
			? ((typeof row.definition === "string"
					? JSON.parse(row.definition)
					: row.definition) as {
					cronPolicy?: {
						cronTemplates?: CronTemplateLike[];
					};
				} | null)
			: null;
		const cronPolicy = def?.cronPolicy;
		const runtimeOverrides = row?.runtimeOverrides
			? ((typeof row.runtimeOverrides === "string"
					? JSON.parse(row.runtimeOverrides)
					: row.runtimeOverrides) as {
					cronPolicy?: {
						cronTemplates?: CronTemplateLike[];
						disableCognitiveDefaults?: boolean;
						disabledCognitiveCronNames?: unknown;
					};
				} | null)
			: null;
		const packTemplates = Array.isArray(cronPolicy?.cronTemplates)
			? (cronPolicy?.cronTemplates ?? [])
			: [];
		const tediCronPolicy = runtimeOverrides?.cronPolicy;
		return {
			ok: true,
			templates: applyTediCronPolicyOverrides(packTemplates, {
				disableCognitiveDefaults:
					tediCronPolicy?.disableCognitiveDefaults === true,
				disabledCognitiveCronNames: Array.isArray(
					tediCronPolicy?.disabledCognitiveCronNames,
				)
					? tediCronPolicy.disabledCognitiveCronNames.filter(
							(name): name is string => typeof name === "string",
						)
					: undefined,
				cronTemplates: Array.isArray(tediCronPolicy?.cronTemplates)
					? tediCronPolicy.cronTemplates
					: undefined,
			}),
		};
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		console.warn(
			`[isolate.cron-reconcile] load templates failed for ${tediId}`,
			{ exception: serializeException(err) },
		);
		// Unknown policy cannot authorize additions or removals. Preserve installed
		// schedules and report degraded state.
		return {
			ok: false,
			templates: [],
			error,
		};
	}
}

/**
 * Agent-tool mutation guard for policy-protected cron names. Reads
 * `cronPolicy.protectedCronNames` from the tedi's policy pack (D1) — the
 * admin-owned, config-driven source; the in-session tool can never set it.
 * FAIL-CLOSED: if protection state is unreadable, the mutation is refused
 * (removes are rare and retryable; silently allowing deletion during a D1
 * blip would defeat the rail). Returns null when admissible.
 */
export async function cronProtectionError(
	host: RuntimeCronHost,
	name: string | null | undefined,
	action: "remove" | "replace",
): Promise<string | null> {
	const target = (name ?? "").trim();
	if (!target) return null;
	const tediId = host.identityValue(host.state.tediId);
	if (!tediId) return null;
	let protectedNames: string[];
	try {
		const row = await getTediRuntimePolicy(coreQueryDb(host.env), tediId);
		const def = row?.definition
			? ((typeof row.definition === "string"
					? JSON.parse(row.definition)
					: row.definition) as {
					cronPolicy?: { protectedCronNames?: unknown };
				} | null)
			: null;
		const names = def?.cronPolicy?.protectedCronNames;
		protectedNames = Array.isArray(names)
			? names.filter((n): n is string => typeof n === "string")
			: [];
	} catch (err) {
		console.warn("[isolate.cron] protection read failed (fail-closed)", {
			exception: exceptionTopology(err),
		});
		return `cron protection state is temporarily unreadable; retry the ${action} shortly`;
	}
	return protectedCronNameError(target, protectedNames, action);
}

/**
 * Reconcile policy-pack cron templates onto this DO's SDK scheduler so D1 is
 * the canonical, drift-free source for tedi crons (vs the in-session `cron`
 * tool, whose adds live only on whichever instance ran them). NAME-keyed via
 * {@link planCronReconcile}: add-if-missing / update-if-changed / leave-else,
 * idempotent across restarts. Only touches `onCronFire` schedules — the
 * framework `isolate-*` maintenance tasks ({@link getScheduledTasks}) are left
 * alone. Fully fail-soft: never throws into startup or a turn.
 */
export function reconcilePolicyPackCrons(
	host: RuntimeCronHost,
	options: { forceUpdate?: boolean } = {},
): Promise<PolicyCronReconcileReceipt> {
	const result = host.cronReconcileQueue.then(() =>
		host.reconcilePolicyPackCronsNow(options),
	);
	host.cronReconcileQueue = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

export async function reconcilePolicyPackCronsNow(
	host: RuntimeCronHost,
	options: { forceUpdate?: boolean } = {},
): Promise<PolicyCronReconcileReceipt> {
	const forceUpdate = options.forceUpdate === true;
	try {
		const tediId = host.identityValue(host.state.tediId);
		if (!tediId) {
			return {
				ok: false,
				forceUpdate,
				templateCount: 0,
				existingCount: 0,
				plannedCount: 0,
				appliedCount: 0,
				actions: [],
				errors: ["tedi identity is unavailable"],
			};
		}
		const templateLoad = await host.loadPolicyPackCronTemplates(tediId);
		const templates = templateLoad.templates;
		const existing = (await host.listSchedules()).filter(
			(s) => s.callback === "onCronFire",
		) as unknown as ScheduleLike[];
		const actions = planCronReconcile(templates, existing, {
			forceUpdate,
			removeStale: templateLoad.ok,
		});
		const applied = await applyCronReconcileActions(actions, {
			cancelSchedule: (id) => host.cancelSchedule(id),
			schedule: (expr, payload, options) =>
				host.schedule(
					expr,
					"onCronFire",
					payload,
					// agents@0.19 cron schedule() deduplicates identical
					// callback+expr+payload by default. An update must mint a
					// distinct id before the prior row can be retired.
					options.fresh ? { idempotent: false } : undefined,
				),
		});
		const errors = [
			...(templateLoad.ok ? [] : [`policy_read:${templateLoad.error}`]),
			...applied.errors,
		];
		if (actions.length) {
			console.log(
				`[isolate.cron-reconcile] applied ${applied.appliedCount}/${actions.length} policy-pack cron action(s) for ${host.state.slug}`,
			);
		}
		return {
			ok: errors.length === 0,
			forceUpdate,
			templateCount: templates.length,
			existingCount: existing.length,
			plannedCount: actions.length,
			appliedCount: applied.appliedCount,
			actions: actions.map(({ op, name }) => ({ op, name })),
			errors,
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.warn("[isolate.cron-reconcile] reconcile failed (no-op):", message);
		return {
			ok: false,
			forceUpdate,
			templateCount: 0,
			existingCount: 0,
			plannedCount: 0,
			appliedCount: 0,
			actions: [],
			errors: [message],
		};
	}
}

export type CronFireRow = {
	id?: string;
	time?: number;
	editable?: EditableCronJob;
};

async function cronInventory(host: RuntimeCronHost) {
	const editable = [...(await listEditableCrons(host.ctx.storage)).values()];
	const ids = new Set(editable.map((job) => job.id));
	const native = (await host.listSchedules()).filter(
		(schedule) => schedule.callback === "onCronFire" && !ids.has(schedule.id),
	);
	return { native, editable };
}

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
				job?.sessionTarget,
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
							: { id: created.id, name },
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
		case "pause":
		case "resume":
		case "remove":
		case "run": {
			const action = input.action;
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

type CronJobPatch = NonNullable<CronToolInput["job"]>;

function editCronSchedule(
	current: EditableCronSchedule,
	patch: NonNullable<CronJobPatch["schedule"]>,
): EditableCronSchedule {
	const kind = patch.kind ?? current.kind;
	const ceiling = cronScheduleCeilingError({ ...patch, kind }, 0, -1);
	if (ceiling) throw new Error(ceiling);
	if (patch.tz !== undefined && kind !== "cron") {
		throw new Error("schedule.tz requires kind=cron");
	}
	if (kind === "cron") {
		const expr = patch.expr ?? (current.kind === "cron" ? current.expr : "");
		if (!expr.trim())
			throw new Error("schedule.expr is required for kind=cron");
		return {
			kind,
			expr,
			tz: patch.tz ?? (current.kind === "cron" ? current.tz : undefined),
		};
	}
	if (kind === "every") {
		const everyMs =
			patch.everyMs ?? (current.kind === "every" ? current.everyMs : 0);
		if (!Number.isFinite(everyMs) || everyMs <= 0 || everyMs > 30 * 86400_000) {
			throw new Error("schedule.everyMs must be positive and at most 30 days");
		}
		return { kind, everyMs: Math.round(everyMs / 1000) * 1000 };
	}
	const at =
		patch.at === undefined
			? current.kind === "at"
				? current.at
				: NaN
			: Date.parse(patch.at);
	if (!Number.isFinite(at))
		throw new Error("schedule.at must be an ISO-8601 timestamp");
	return { kind, at };
}

async function changeEditableCron(
	host: RuntimeCronHost,
	previous: EditableCronJob,
	action: "edit" | "pause" | "resume",
	patch: CronJobPatch | undefined,
	boundSessionKey?: string,
) {
	if (
		(action === "pause" && previous.paused) ||
		(action === "resume" && !previous.paused)
	) {
		return previous;
	}
	if (action === "edit" && !patch) throw new Error("job is required for edit");

	const now = Date.now();
	const name = patch?.name?.trim() ?? previous.payload.name;
	if (patch?.name !== undefined && !name)
		throw new Error("job.name must not be blank");
	if (name !== previous.payload.name) {
		const protection = await host.cronProtectionError(name, "replace");
		if (protection) throw new Error(protection);
		const { native, editable } = await cronInventory(host);
		if (
			cronSchedulesSupersededByName(name, [
				...native,
				...editable.map(editableScheduleRow),
			]).length
		) {
			throw new Error(`a cron job named "${name}" already exists`);
		}
	}
	const message = (
		patch?.message ??
		patch?.payload?.message ??
		patch?.payload?.text ??
		previous.payload.message
	).trim();
	if (!message) throw new Error("job.message must not be blank");
	const schedule = patch?.schedule
		? editCronSchedule(previous.schedule, patch.schedule)
		: previous.schedule;
	const paused = action === "pause" || (action === "edit" && previous.paused);
	const expiry =
		patch?.expiresAt !== undefined || schedule.kind !== previous.schedule.kind
			? resolveCronExpiry(schedule.kind, patch?.expiresAt, now)
			: { expiresAtMs: previous.payload.expiresAtMs };
	if ("error" in expiry) throw new Error(expiry.error);
	const sessionKey =
		patch?.sessionTarget === undefined
			? previous.payload.sessionKey
			: resolveCronSessionKey(patch.sessionTarget, boundSessionKey);
	const payload: CronFirePayload = {
		...previous.payload,
		message,
		name,
		sessionKey,
		expiresAtMs: expiry.expiresAtMs,
		pacing:
			schedule.kind === "cron"
				? { expr: schedule.expr, tz: schedule.tz }
				: { everyMs: schedule.kind === "every" ? schedule.everyMs : 0 },
	};
	const at =
		action === "pause"
			? 0
			: patch?.schedule || !previous.wake
				? nextEditableCronTime(schedule, now)
				: previous.wake.at;
	if (
		!paused &&
		schedule.kind === "at" &&
		at <= now &&
		(previous.paused || patch?.schedule)
	) {
		throw new Error(
			"The one-time job's time has passed. Edit job.schedule.at before resuming.",
		);
	}
	if (!paused && isCronFireExpired(payload, now)) {
		throw new Error("The job has expired. Edit job.expiresAt to renew it.");
	}
	return saveEditableCron(
		host,
		{ ...previous, revision: crypto.randomUUID(), schedule, paused, payload },
		at,
		previous,
	);
}

export async function onEditableCronWake(
	host: RuntimeCronHost,
	wake: EditableCronWake,
) {
	const storage = host.ctx.storage;
	const job = await serializeCronChange(storage, () =>
		prepareEditableCronWake(host, wake, Date.now()),
	);
	if (!job) return;
	await host.onCronFire(job.payload, {
		id: job.id,
		time: wake.at / 1000,
		editable: job,
	});
	if (job.schedule.kind === "at") {
		await serializeCronChange(storage, () =>
			deleteEditableCronRevision(host, wake),
		);
	}
}

export function durableObjectReference(host: RuntimeCronHost): string {
	try {
		return host.name;
	} catch {
		// Legacy Agent objects created before PartyServer persisted its name can
		// still be addressed by an opaque Durable Object id.
		return host.ctx.id.toString();
	}
}

/**
 * Whether THIS DO is an orphaned (zombie) isolate — its own DO name is no
 * longer the tedi's canonical `isolate_agent_id` in D1. Fail-safe: resolves
 * the tediId from persisted DO state (a zombie keeps its own SQLite across a
 * rebind), reads the canonical id from D1, and only reports orphan on a
 * definite mismatch. A successful lookup with no row proves the tedi was
 * deleted, and a retired row proves it is out of service; both are definitive. Missing local identity, a present row with
 * no canonical id, and lookup errors remain fail-safe (`false`).
 */
export async function isOrphanedIsolateForCron(
	host: RuntimeCronHost,
): Promise<boolean> {
	const tediId = host.identityValue(host.state.tediId);
	if (!tediId) throw new Error("Canonical runtime identity is missing");
	const row = await readRuntimeReplicaFirst(host.env, (db) =>
		getTediRuntimeCanonicalIsolateId(db, tediId),
	);
	// A retired tedi keeps its row, but nothing should wake it: five retired
	// tedis still ran maintenance every five minutes on 22 Nov 2026.
	if (row.retired) return true;
	if (row.exists && !row.isolateAgentId)
		throw new Error("Canonical runtime custody is unresolved");
	// A successful query with no row proves this persisted DO outlived a hard
	// delete. A present row with no canonical isolate remains ambiguous and
	// therefore fail-safe (fire normally).
	return isOrphanedIsolateDo(
		host.durableObjectReference(),
		row.isolateAgentId,
		row.exists,
	);
}

/**
 * Agents 0.23 cancels the job before emitting schedule:cancel. A legacy
 * unnamed object's event may still throw; confirm removal through the public
 * scheduler API. Never query the retired cf_agents_schedules table.
 */
export async function confirmLegacyOrphanScheduleRemoval(
	host: RuntimeCronHost,
	scheduleIds: string[],
): Promise<string[]> {
	const deleted: string[] = [];
	for (const scheduleId of scheduleIds) {
		if (!(await host.getScheduleById(scheduleId))) deleted.push(scheduleId);
	}
	return deleted;
}

/**
 * Cancel every schedule only after this DO proves it is orphaned against the
 * canonical tedi row. This includes named cron jobs and the parent's
 * static maintenance tasks: leaving either class installed can wake a deleted
 * tedi and, for brain-digest maintenance, spend inference tokens. Public so an
 * operator can safely clean a known zombie
 * through a cross-script Durable Object RPC binding. An optional persisted-
 * slug allowlist lets an operator scan opaque object ids without touching any
 * other orphan; active tedis are always a no-op.
 */
export async function cleanupOrphanSchedules(
	host: RuntimeCronHost,
	input?: { expectedSlugs?: string[] },
): Promise<{
	doName: string;
	tediId: string;
	slug: string;
	orphaned: boolean;
	skippedReason?: "identity_missing" | "slug_mismatch";
	cancelledScheduleIds: string[];
	failedScheduleIds: string[];
	remainingScheduleIds: string[];
}> {
	const doName = host.durableObjectReference();
	const tediId = host.identityValue(host.state.tediId) ?? "";
	const slug = host.identityValue(host.state.slug) ?? "";
	if (!tediId || !slug) {
		return {
			doName,
			tediId,
			slug,
			orphaned: false,
			skippedReason: "identity_missing",
			cancelledScheduleIds: [],
			failedScheduleIds: [],
			remainingScheduleIds: [],
		};
	}
	const expectedSlugs = (input?.expectedSlugs ?? [])
		.map((value) => host.identityValue(value))
		.filter((value): value is string => Boolean(value))
		.slice(0, 8);
	if (expectedSlugs.length > 0 && !expectedSlugs.includes(slug)) {
		return {
			doName,
			tediId,
			slug,
			orphaned: false,
			skippedReason: "slug_mismatch",
			cancelledScheduleIds: [],
			failedScheduleIds: [],
			remainingScheduleIds: [],
		};
	}
	if (!(await host.isOrphanedIsolateForCron())) {
		return {
			doName,
			tediId,
			slug,
			orphaned: false,
			cancelledScheduleIds: [],
			failedScheduleIds: [],
			remainingScheduleIds: [],
		};
	}

	const orphanSchedules = await host.listSchedules();
	const cancelledScheduleIds: string[] = [];
	const failedScheduleIds: string[] = [];
	const legacyFallbackScheduleIds: string[] = [];
	const isLegacyUnnamedObject = doName === host.ctx.id.toString();
	for (const schedule of orphanSchedules) {
		try {
			const cancelled = await host.cancelSchedule(schedule.id);
			if (cancelled) cancelledScheduleIds.push(schedule.id);
			else failedScheduleIds.push(schedule.id);
		} catch {
			if (isLegacyUnnamedObject) {
				legacyFallbackScheduleIds.push(schedule.id);
			} else {
				failedScheduleIds.push(schedule.id);
			}
		}
	}
	if (legacyFallbackScheduleIds.length > 0) {
		const fallbackDeleted = new Set(
			await host.confirmLegacyOrphanScheduleRemoval(legacyFallbackScheduleIds),
		);
		for (const scheduleId of legacyFallbackScheduleIds) {
			if (fallbackDeleted.has(scheduleId)) {
				cancelledScheduleIds.push(scheduleId);
			} else {
				failedScheduleIds.push(scheduleId);
			}
		}
	}
	const remainingScheduleIds = (await host.listSchedules()).map(
		(schedule) => schedule.id,
	);
	return {
		doName,
		tediId,
		slug,
		orphaned: true,
		cancelledScheduleIds,
		failedScheduleIds,
		remainingScheduleIds,
	};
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
	// Orphaned-DO self-heal (see isOrphanedIsolateDo in cron.ts). A rebind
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
	// Platform templates retain their schedule-ID guard. Tool-created tasks
	// use durable named-task pacing below.
	if (row?.id && (payload.source !== "tool" || row.editable)) {
		try {
			const open = await openCronRun(
				host.ctx.storage,
				row.id,
				buildWorkflowInstanceId(fireKey),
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
	// scheduled fires until the next UTC day instead of starting turns that
	// fail the same way. Skip before opening a run or execution stamp; the
	// Agents-SDK schedule remains installed and resumes automatically.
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
				workflowId: buildWorkflowInstanceId(fireKey),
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
			stable = await facet.waitUntilStable({ timeout: 30_000 });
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
			return { status: "skipped", reason: "conversation_unstable" };
		}
		const conversationId = buildTediConversationId({
			tediRef: slug || tediId,
			sessionKey,
		});
		// Cloudflare Workflow instance ids reject colons — fireKey is colon-delimited
		// (e.g. "cron:job-id:1234567890"), so sanitize to a valid, deterministic id.
		// Same derivation as the inject and cancel paths — same fireKey → same id.
		const workflowInstanceId = buildWorkflowInstanceId(fireKey);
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
	} finally {
		if (pacedName && !dispatchAttempted) {
			await finishCronTask(
				host.ctx.storage,
				pacedName,
				buildWorkflowInstanceId(fireKey),
				Date.now(),
			);
		}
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
