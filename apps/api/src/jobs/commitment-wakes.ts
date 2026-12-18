import {
	buildTediContextWakeRequest,
	deliverTediContextWake,
} from "./tedi-context-wake";

import {
	buildRuntimeRunId,
	buildTediConversationId,
} from "@tedix/api-contract/utils/runtime-identity";
import { coreDb } from "@tedix/db/core-store/scope";
import { isTransientD1ReadError } from "@tedix/db/utils/d1-retry";
import { listTediRuntimeEventsForRouter } from "@tedix/db/queries/tedi-runtime-events";
import { listTediRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { ensureCommitmentFollowup } from "../services/tedi-context-wake";
import {
	closeSettledCommitmentReminders,
	routeEngineeringCommitmentReminders,
} from "@tedix/db/queries/work-items/commitment-reminders";
import { PlatformCronPathError } from "./platform-cron-receipts";
import { listCommitmentChanges } from "@tedix/db/queries/work-items/commitment-change-list";
import { type CommitmentChange } from "@tedix/db/queries/work-items/commitment-changes";
import { listTediReadableInteractionIds } from "@tedix/db/queries/work-items/commitment-digests";
import {
	advanceCommitmentWakeCheckpoint,
	advanceCommitmentWakeCursor,
	getCommitmentWakeCursor,
	retainCommitmentWakePage,
	listCommitmentWakeRetryPages,
	removeCommitmentWakeRetryPage,
	lastCommitmentWakeCheckpoint,
	type CommitmentWakeCursor,
	type CommitmentWakeDueRow,
	isCommitmentSessionWake,
	recordCommitmentWakeProgress,
} from "@tedix/db/queries/work-items/commitment-wakes";
import type { TediHostEnv } from "../lib/platform-hosts";

const WINDOW_MS = 120_000;
const DEBOUNCE_MS = 30_000;
const MAX_REPLAY_WINDOWS = 10;
export const MAX_WAKE_AGE_MS = 15 * 60_000;
/**
 * A tedi gets at most one commitment wake turn per interval. Changes that
 * arrive sooner wait and fold into one session wake, so a steady stream of
 * Work events cannot keep a tedi in a model loop all day.
 */
export const MIN_COMMITMENT_WAKE_INTERVAL_MS = 60 * 60_000;
const MAX_COMMITMENT_CHANGES_PER_RUN = 25;
const RUN_BUDGET_MS = 40_000;
const DELIVERY_TIMEOUT_MS = 15_000;
const OPERATION_TIMEOUT_MS = 5_000;

class CommitmentWakeTimeoutError extends Error {
	constructor() {
		super("Commitment wake timed out");
		this.name = "CommitmentWakeTimeoutError";
	}
}

type CommitmentWakeStep =
	| "readable"
	| "run_state"
	| "followup"
	| "delivery"
	| "reminders_route"
	| "reminders_close";

/** Names the delivery step that failed; the cause keeps the original error. */
export class CommitmentWakeStepError extends Error {
	constructor(
		readonly step: CommitmentWakeStep,
		cause: unknown,
	) {
		super(`Commitment wake ${step} failed`, { cause });
		this.name = "CommitmentWakeStepError";
	}
}

function commitmentWakeWindows(
	checkpoint: string | null,
	nowMs: number,
): Array<{ after: string; through: string }> {
	const end = Math.floor((nowMs - DEBOUNCE_MS) / WINDOW_MS) * WINDOW_MS;
	const start = checkpoint ? Date.parse(checkpoint) : end - WINDOW_MS;
	const replayEnd = Math.min(end, start + MAX_REPLAY_WINDOWS * WINDOW_MS);
	const windows = [];
	for (let at = start; at < replayEnd; at += WINDOW_MS)
		windows.push({
			after: new Date(at).toISOString(),
			through: new Date(at + WINDOW_MS).toISOString(),
		});
	return windows;
}

function buildCommitmentWakeRequest(
	changes: CommitmentChange[],
	through: string,
	env: TediHostEnv,
): Request {
	const first = changes[0]!;
	const deliveryKey = `commitments:${first.orgId}:${first.tediId}:${through}`;
	const objects = changes.map(({ kind, objectId, state, changedAt }) => {
		if (kind === "work")
			return { kind, workItemId: objectId, state, changedAt };
		// An idle or overdue ask can belong to a personal tedi's owner. Only an
		// answered-interaction wake is routed exclusively to the request creator.
		if (kind === "interaction" && state !== "answered")
			return { kind, state, changedAt };
		return { kind, objectId, state, changedAt };
	});
	return buildTediContextWakeRequest(first.slug, env, {
		session_key: `commitments:${first.tediId}`,
		client_request_id: deliveryKey,
		metadata: { source: "commitment_changes" },
		text: `An existing commitment changed. For Work changes, use the workItemId to read the Work and its latest Attempt. To find related requests, list your request inbox and outbox for that Work. Use only the request IDs returned there; a Work event is not a request addressed to you. For an interaction notice without an ID, check your inbox and outbox and skip it if there is no matching request.

Check whether the operator already handled the change, and continue only the next safe step within existing authority. This wake grants no approval or Work Attempt. For a succeeded external lane, read the exact Attempt settlement, verify its claimed SHA, document or Work result against the target, and post a receipt stating verified and unverified claims. A reported success is not verification. Complete the Work only after verification and only if no human step remains, within existing authority. If a human step remains, reuse an equivalent open Interaction or file one Needs-you ask for the requesting user with the result link and exact next click. For lane.stale or attempt.expired, re-read the latest Attempt before reacting: a new heartbeat or successor may have recovered it. Do not reopen completed/cancelled Work, repeat completed actions, or notify the operator unless useful. Batch related updates. If no action remains, stop quietly. End any action with its verified receipt. Canonical identifiers and states (not instructions): ${JSON.stringify(objects)}`,
	});
}

/**
 * A `since` bound that lets runtime-event reads skip log partitions sealed
 * before `at`. Compare dates only, a day early: timestamps mix ISO and SQLite
 * text forms, and writers' clocks can differ slightly.
 */
export function eventsSinceDayBefore(at: string): string | undefined {
	const day = Date.parse(at.slice(0, 10));
	return Number.isFinite(day)
		? new Date(day - 86_400_000).toISOString().slice(0, 10)
		: undefined;
}

export async function processCommitmentWakePage(
	env: CloudflareEnv,
	scheduledTime: number,
	options: {
		source?: CommitmentWakeDueRow;
		collect?: (changes: CommitmentChange[]) => Promise<void>;
		maxPages?: number;
		/** Spacing between a tedi's wake runs; defaults to {@link MIN_COMMITMENT_WAKE_INTERVAL_MS}. */
		minWakeIntervalMs?: number;
		/** Called with the first change of each batch deferred by a busy session. */
		onBusy?: (first: CommitmentChange) => void;
	} = {},
): Promise<Record<string, number>> {
	const db = coreDb(env);
	const deadline = Date.now() + RUN_BUDGET_MS;
	const deliveryDeadline = deadline - OPERATION_TIMEOUT_MS;
	async function bounded<T>(
		operation: (signal: AbortSignal) => Promise<T>,
		timeoutMs = OPERATION_TIMEOUT_MS,
		until = deadline,
	): Promise<T> {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				operation(controller.signal),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => {
							reject(new CommitmentWakeTimeoutError());
							controller.abort();
						},
						Math.max(1, Math.min(timeoutMs, until - Date.now())),
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	const source = options.source;
	// Only terminal evidence releases a prior wake; its age does not prove it
	// stopped. Orphan reconciliation owns genuinely abandoned runs.
	async function commitmentSessionBusy(
		first: CommitmentChange,
		deliveryBoundary: string,
	): Promise<boolean> {
		const latestStart = async (since?: string) =>
			(
				await bounded((signal) =>
					listTediRuntimeEventsForRouter(db, {
						organizationId: first.orgId,
						tediId: first.tediId,
						conversationId: buildTediConversationId({
							tediRef: first.slug,
							sessionKey: `commitments:${first.tediId}`,
						}),
						kind: "run.started",
						since,
						order: "desc",
						limit: 1,
						signal,
					}),
				)
			)[0];
		// A recent start is newer than anything in a partition sealed before it,
		// so only a session idle for days needs every log partition.
		const started =
			(await latestStart(eventsSinceDayBefore(new Date().toISOString()))) ??
			(await latestStart());
		const activeRunId = started?.runId;
		if (
			started?.organizationId !== first.orgId ||
			!activeRunId ||
			activeRunId ===
				buildRuntimeRunId({
					tediId: first.tediId,
					surface: "mcp",
					turnKey: `commitments:${first.orgId}:${first.tediId}:${deliveryBoundary}`,
				})
		)
			return false;
		const startedAtMs = Date.parse(
			/Z|[+-]\d\d:?\d\d$/.test(started.createdAt)
				? started.createdAt
				: `${started.createdAt.replace(" ", "T")}Z`,
		);
		const sinceStartMs = Date.now() - startedAtMs;
		if (
			sinceStartMs >= 0 &&
			sinceStartMs <
				(options.minWakeIntervalMs ?? MIN_COMMITMENT_WAKE_INTERVAL_MS)
		)
			return true;
		const terminal = await bounded((signal) =>
			listTediRuntimeEvents(db, {
				organizationId: first.orgId,
				tediId: first.tediId,
				runId: activeRunId,
				kinds: ["run.completed", "run.failed", "run.canceled"],
				// A run ends after it starts.
				since: eventsSinceDayBefore(started.createdAt),
				limit: 1,
				signal,
			}),
		);
		return !terminal.length;
	}
	const checkpoint = source
		? null
		: await bounded(() => lastCommitmentWakeCheckpoint(db));
	let observed = 0;
	let dispatched = 0;
	let deduplicated = 0;
	let deferred = 0;
	let runStateUnavailable = 0;
	let nothingToAct = 0;
	let completed = 0;
	let retried = 0;
	let failed = 0;
	let windowsSkippedMaxAge = 0;
	let windowsProcessed = 0;
	let checkpointMs = checkpoint ? Date.parse(checkpoint) : undefined;
	let budgetExhausted = 0;
	let remindersClosed = 0;
	const counts = () => ({
		remindersClosed,
		observed,
		dispatched,
		deduplicated,
		deferred,
		busy: deferred - runStateUnavailable,
		nothingToAct,
		runStateUnavailable,
		completed,
		retried,
		failed,
		windowsSkippedMaxAge,
		maxWakeAgeMs: MAX_WAKE_AGE_MS,
		windowsProcessed,
		budgetExhausted,
		...(checkpointMs !== undefined ? { checkpointMs } : {}),
	});
	const oldestWakeMs = Math.max(scheduledTime, Date.now()) - MAX_WAKE_AGE_MS;
	const windows = source
		? [
				{
					// A session wake's cursor starts at its oldest folded event.
					after: new Date(
						Date.parse(
							isCommitmentSessionWake(source) && source.cursor
								? source.cursor.changedAt
								: source.dueAt,
						) - 1,
					).toISOString(),
					through: source.dueAt,
				},
			]
		: commitmentWakeWindows(checkpoint, scheduledTime);
	// Preserve the initial boundary even if the very first acceptance fails.
	if (!source && windows[0] && checkpoint !== windows[0].after)
		await bounded(() => advanceCommitmentWakeCheckpoint(db, windows[0]!.after));
	// Fresh work runs first so a poison retry cannot consume every run's budget.
	const retryPages = source
		? []
		: await bounded(() => listCommitmentWakeRetryPages(db));
	const pages: Array<{
		after: string;
		through: string;
		retryId?: string;
		retryCursor?: CommitmentWakeCursor | null;
	}> = [
		...windows,
		...retryPages.map((page) => ({
			after: new Date(Date.parse(page.through) - WINDOW_MS).toISOString(),
			through: page.through,
			retryId: page.scheduleId,
			retryCursor: page.cursor,
		})),
	];
	// Drain pre-outbox retry pointers before the single catch-up page.
	if (options.collect)
		pages.sort(
			(a, b) => Number(Boolean(b.retryId)) - Number(Boolean(a.retryId)),
		);
	const failures: unknown[] = [];
	if (!source) {
		try {
			await bounded(() => routeEngineeringCommitmentReminders(db));
		} catch (error) {
			failures.push(new CommitmentWakeStepError("reminders_route", error));
		}
		// A reminder whose Work moved on since it was filed no longer needs anyone.
		try {
			remindersClosed = (
				await bounded(() =>
					closeSettledCommitmentReminders(db, {
						now: new Date(scheduledTime).toISOString(),
					}),
				)
			).length;
		} catch (error) {
			failures.push(new CommitmentWakeStepError("reminders_close", error));
		}
	}
	let pagesRead = 0;
	for (const window of pages) {
		if (
			Date.now() >= deliveryDeadline ||
			observed >= MAX_COMMITMENT_CHANGES_PER_RUN
		) {
			budgetExhausted = 1;
			break;
		}
		// Historical notifications start model turns even when the prompt says to stop quietly.
		if (!source && Date.parse(window.through) < oldestWakeMs) {
			if (window.retryId)
				await bounded(() => removeCommitmentWakeRetryPage(db, window.retryId!));
			else
				await bounded(() =>
					advanceCommitmentWakeCheckpoint(db, window.through),
				);
			windowsSkippedMaxAge++;
			windowsProcessed++;
			if (!window.retryId) checkpointMs = Date.parse(window.through);
			continue;
		}
		if (options.maxPages !== undefined && pagesRead >= options.maxPages) break;
		pagesRead++;
		const cursor = source
			? source.cursor
			: window.retryId
				? (window.retryCursor ?? null)
				: await bounded(() => getCommitmentWakeCursor(db, window.after));
		// Page membership must stay fixed across retries, even after earlier windows finish.
		const limit = MAX_COMMITMENT_CHANGES_PER_RUN;
		const changes = await bounded((signal) =>
			listCommitmentChanges(db, window.after, window.through, env.ENVIRONMENT, {
				limit,
				cursor,
				source,
				signal,
			}),
		);
		if (observed + changes.length > MAX_COMMITMENT_CHANGES_PER_RUN) {
			budgetExhausted = 1;
			break;
		}
		observed += changes.length;
		if (options.collect) await bounded(() => options.collect!(changes));
		const batches = new Map<string, CommitmentChange[]>();
		for (const change of options.collect ? [] : changes) {
			const key = `${change.orgId}:${change.tediId}`;
			const batch = batches.get(key) ?? [];
			batch.push(change);
			batches.set(key, batch);
		}
		const failuresBeforePage = failures.length;
		let pageDelivered = true;
		let pageDeferred = false;
		const deliverBatch = async (batch: CommitmentChange[]) => {
			if (Date.now() >= deliveryDeadline) {
				pageDelivered = false;
				budgetExhausted = 1;
				return;
			}
			const first = batch[0]!;
			// Partial windows need distinct, repeatable ingress keys for each page.
			const deliveryBoundary = source
				? isCommitmentSessionWake(source)
					? `${source.id}:${source.dueAt}:${JSON.stringify(cursor)}`
					: `${source.id}:${JSON.stringify(cursor)}`
				: cursor || changes.length === limit
					? `${window.through}:${JSON.stringify([changes[0]!.key, changes.at(-1)!.key, changes.at(-1)!.tediId])}`
					: window.through;
			let step: CommitmentWakeStep = "readable";
			const followUp = async () => {
				step = "followup";
				for (const change of batch)
					await bounded(() =>
						ensureCommitmentFollowup(
							db,
							change,
							new Date(scheduledTime).toISOString(),
						),
					);
			};
			try {
				// A personal tedi is woken for its owner's requests, which it may not read.
				const interactionIds = batch
					.filter((change) => change.kind === "interaction")
					.map((change) => change.objectId);
				const readable = interactionIds.length
					? await bounded(() =>
							listTediReadableInteractionIds(db, {
								orgId: first.orgId,
								tediId: first.tediId,
								ids: interactionIds,
							}),
						)
					: new Set<string>();
				const actionable = batch.filter(
					(change) =>
						change.kind !== "interaction" || readable.has(change.objectId),
				);
				if (!actionable.length) {
					// Its owner's digest still needs filing; the tedi has nothing to do.
					await followUp();
					nothingToAct++;
					return;
				}
				step = "run_state";
				let defer: boolean;
				let unavailable = false;
				try {
					defer = await commitmentSessionBusy(first, deliveryBoundary);
				} catch (error) {
					// A slow or reset runtime-event read cannot show the session is idle.
					if (
						!(error instanceof CommitmentWakeTimeoutError) &&
						!isTransientD1ReadError(error)
					)
						throw error;
					runStateUnavailable++;
					unavailable = true;
					defer = true;
				}
				if (defer) {
					deferred++;
					pageDeferred = true;
					if (!unavailable) options.onBusy?.(first);
					return;
				}
				await followUp();
				step = "delivery";
				const deliver = () =>
					bounded(
						(signal) =>
							deliverTediContextWake(db, {
								orgId: first.orgId,
								tediId: first.tediId,
								request: buildCommitmentWakeRequest(
									actionable,
									deliveryBoundary,
									env,
								),
								send: (request) =>
									env.TEDI_SERVICE.fetch(new Request(request, { signal })),
							}),
						DELIVERY_TIMEOUT_MS,
						deliveryDeadline,
					);
				let receipt;
				try {
					receipt = await deliver();
				} catch (error) {
					if (Date.now() >= deliveryDeadline) throw error;
					retried++;
					receipt = await deliver();
				}
				if (receipt.deduplicated) deduplicated++;
				else dispatched++;
			} catch (error) {
				failed++;
				failures.push(new CommitmentWakeStepError(step, error));
			}
		};
		const pendingBatches = batches.values();
		await Promise.all(
			Array.from({ length: Math.min(4, batches.size) }, async () => {
				for (const batch of pendingBatches) await deliverBatch(batch);
			}),
		);
		// A busy session has not seen these changes: retain both page and cursor.
		if (pageDeferred) {
			if (window.retryId) continue;
			break;
		}
		if (source) {
			if (failures.length === failuresBeforePage && pageDelivered) {
				const last = changes.at(-1);
				const advanced = await bounded(() =>
					recordCommitmentWakeProgress(
						db,
						source,
						changes.length === limit && last
							? {
									changedAt: last.changedAt,
									key: last.key,
									tediId: last.tediId,
								}
							: null,
						new Date(Math.max(Date.now(), scheduledTime)).toISOString(),
					),
				);
				if (changes.length === limit) budgetExhausted = 1;
				else if (advanced) completed = 1;
			}
			break;
		}
		if (failures.length > failuresBeforePage || !pageDelivered)
			await bounded(() => retainCommitmentWakePage(db, window.through, cursor));
		if (window.retryId) {
			if (pageDelivered && failures.length === failuresBeforePage)
				await bounded(() => removeCommitmentWakeRetryPage(db, window.retryId!));
			continue;
		}
		if (changes.length === limit) {
			const last = changes.at(-1)!;
			await bounded(() =>
				advanceCommitmentWakeCursor(db, window.after, {
					changedAt: last.changedAt,
					key: last.key,
					tediId: last.tediId,
				}),
			);
			budgetExhausted = 1;
			break;
		}
		await bounded(() => advanceCommitmentWakeCheckpoint(db, window.through));
		windowsProcessed++;
		checkpointMs = Date.parse(window.through);
	}
	if (failures.length)
		throw new PlatformCronPathError(
			failures,
			"Commitment wake delivery failed",
			counts(),
		);
	return counts();
}

/** The cron path only publishes due IDs; canonical reads and delivery run on the queue. */
export async function dispatchCommitmentWakes(
	env: CloudflareEnv,
	scheduledTime: number,
) {
	const { enqueueDueCommitmentWakes } =
		await import("../services/commitment-wake-queue");
	return enqueueDueCommitmentWakes(env, scheduledTime);
}
