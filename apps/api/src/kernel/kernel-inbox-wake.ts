import { isDurableObjectMemoryLimitReset } from "agents";
import type { BaseContext } from "../rpc/context";
import type { KernelTurnWorkInput } from "../rpc/routers/kernel/turn-work-context";
import { resolveInboxWakeDelayMs } from "./inbox-wake-recovery";
import { loadKernelTurnDelegation } from "./kernel-lazy";
import type { KernelWakeCursor } from "@tedix/db/queries/kernel-do-storage";
import type { KernelWakeQueue } from "@tedix/db/schema/cognitive-runtime";
import type { KernelDO } from "./kernel-do";
import {
	KERNEL_TURN_WATCHDOG_SECONDS,
	kernelErrorMessage,
	withStore,
} from "./kernel-execution";

// ─────────────────────────────────────────────────────────────────────────────
// Inbox-wake constants — phase-1 (dark, additive, flag-gated)
// ─────────────────────────────────────────────────────────────────────────────

/** ms from turn-end to stranded-wake alarm fire. */
const INBOX_WAKE_STRANDED_DELAY_MS = 500;
/** Rows one alarm can turn into summaries. */
const INBOX_WAKE_BATCH = 50;
const INBOX_WAKE_RETRY_MS = 30_000;
const INBOX_WAKE_RETRY_MAX_MS = 60 * 60_000;
const INBOX_WAKE_CURSOR_KEY = "inbox-wake-cursor";

type InboxWakeReceipt = {
	runId: string;
	rowIds: string[];
	/** Failed turns since the conversation's last acknowledged wake. */
	failures?: number;
};

function inboxWakeReceiptKey(organizationId: string, conversationId: string) {
	return `inbox-wake-receipt:${organizationId}:${conversationId}`;
}

/**
 * Wake rows a wake turn left pending because their direct parent stayed open,
 * keyed by wake-row id. Each retry waits longer; after the last one the row is
 * acknowledged and the reconcile sweep keeps owning the parent.
 */
type InboxWakeHolds = Record<string, { attempts: number; notBefore: number }>;
const INBOX_WAKE_HOLD_MAX_ATTEMPTS = 8;
const INBOX_WAKE_HOLD_MAX_DELAY_MS = 8 * 60_000;

function inboxWakeHoldKey(organizationId: string, conversationId: string) {
	return `inbox-wake-hold:${organizationId}:${conversationId}`;
}

/** Child runs a wake turn reported as held (`metadata.kernelInboxWake`). */
export function heldInboxWakeChildRunIds(metadata: unknown): string[] {
	const wake =
		metadata && typeof metadata === "object"
			? (metadata as { kernelInboxWake?: { heldChildRunIds?: unknown } })
					.kernelInboxWake
			: undefined;
	const ids = wake?.heldChildRunIds;
	return Array.isArray(ids)
		? ids.filter((id): id is string => typeof id === "string")
		: [];
}

/** Storage key for the stranded-wake flag (persists across hibernation). */
const INBOX_WAKE_STRANDED_KEY = "inboxWakeStranded";
/** Storage key for the conversationId associated with a pending stranded wake. */
const INBOX_WAKE_STRANDED_CONV_KEY = "inboxWakeStrandedConv";
export const kernelInboxWake = {
	inboxWakeDelayMs(this: KernelDO): number {
		return resolveInboxWakeDelayMs(
			(this["env"] as unknown as Record<string, string>)
				.KERNEL_INBOX_WAKE_DELAY_MS,
		);
	},

	/**
	 * Acknowledge the receipt's wake rows, except rows for `heldChildRunIds`:
	 * their direct parent is still open, so they stay pending and a later wake
	 * reconciles the parent again.
	 */
	async acknowledgeInboxWakeReceipt(
		this: KernelDO,
		{ db }: Pick<BaseContext, "db">,
		{
			organizationId,
			conversationId,
			runId,
		}: Pick<KernelTurnWorkInput, "organizationId" | "conversationId" | "runId">,
		heldChildRunIds: readonly string[] = [],
	): Promise<void> {
		const kv = this["ctx"].storage.kv;
		const key = inboxWakeReceiptKey(organizationId, conversationId);
		const receipt = kv.get<InboxWakeReceipt>(key);
		if (receipt?.runId !== runId) return;
		const { acknowledgeKernelWake, listPendingKernelWakes } =
			await import("@tedix/db/queries/kernel-do-storage");
		const held = new Set(heldChildRunIds);
		const heldRowIds = new Set(
			held.size === 0
				? []
				: (
						await listPendingKernelWakes(db, {
							organizationId,
							limit: receipt.rowIds.length,
							receipt: { conversationId, rowIds: receipt.rowIds },
						})
					)
						.filter((row) => held.has(row.childRunId))
						.map((row) => row.id),
		);
		const holdKey = inboxWakeHoldKey(organizationId, conversationId);
		const holds = { ...kv.get<InboxWakeHolds>(holdKey) };
		const now = Date.now();
		for (const id of receipt.rowIds) {
			const attempts = (holds[id]?.attempts ?? 0) + 1;
			if (!heldRowIds.has(id)) {
				delete holds[id];
			} else if (attempts > INBOX_WAKE_HOLD_MAX_ATTEMPTS) {
				console.warn("[inboxWake] releasing wake whose parent stayed open", {
					conversationId,
					attempts: attempts - 1,
				});
				heldRowIds.delete(id);
				delete holds[id];
			} else {
				holds[id] = {
					attempts,
					notBefore:
						now +
						Math.min(
							INBOX_WAKE_RETRY_MS * 2 ** (attempts - 1),
							INBOX_WAKE_HOLD_MAX_DELAY_MS,
						),
				};
			}
		}
		await acknowledgeKernelWake(db, {
			organizationId,
			conversationId,
			ids: receipt.rowIds.filter((id) => !heldRowIds.has(id)),
			ackedAt: new Date(now).toISOString(),
		});
		if (Object.keys(holds).length > 0) kv.put(holdKey, holds);
		else kv.delete(holdKey);
		if (kv.get<InboxWakeReceipt>(key)?.runId === runId) kv.delete(key);
	},

	// ─────────────────────────────────────────────────────────────────────────
	// Inbox-wake lifecycle — phase-1 (dark, additive, flag-gated)
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Called by `notifyKernelChildComplete` (cognitive-runtime.ts) via DO RPC when a delegated child run reaches a
	 * terminal state. Writes to kernel_wake_queue (already done by the caller before this RPC), then schedules a short
	 * debounced DO alarm: if an earlier alarm is already pending at a sooner time, skip. If an active turn is running for
	 * the conversation, set the stranded flag so `onTurnEnded` arms the alarm instead. Public so the DO RPC binding can
	 * call it via stub.scheduleWakeAlarm(…).
	 */
	async scheduleWakeAlarm(
		this: KernelDO,
		parentConversationId: string,
		childRunId: string,
		childStatus: string,
	): Promise<void> {
		return withStore(this["env"], this["ctx"], async () => {
			try {
				// If a turn is actively running for this conversation, strand: arm the
				// alarm from onTurnEnded instead to avoid injecting over an in-flight turn.
				const activeTurn = this.state.activeTurn;
				if (activeTurn && activeTurn.conversationId === parentConversationId) {
					await this["ctx"].storage.put(INBOX_WAKE_STRANDED_KEY, true);
					await this["ctx"].storage.put(
						INBOX_WAKE_STRANDED_CONV_KEY,
						parentConversationId,
					);
					console.warn(
						"[inboxWake] active turn in progress — stranded wake queued",
						{ parentConversationId, childRunId, childStatus },
					);
					return;
				}
				await this["ensureStorageAlarm"](
					Date.now() + this["inboxWakeDelayMs"](),
				);
			} catch (error) {
				console.warn(
					"[inboxWake] scheduleWakeAlarm failed",
					kernelErrorMessage(error),
				);
			}
		});
	},

	/**
	 * A saved retry and the wake alarm share one run for an outstanding receipt.
	 * Only the kernel alarm creates receipts, from canonical pending queue rows.
	 */
	async processInboxWakeConversation(
		this: KernelDO,
		context: BaseContext,
		organizationId: string,
		conversationId: string,
		page: KernelWakeQueue[],
	): Promise<void> {
		const {
			findLegacyKernelWakeReceipt,
			getKernelRunForRecovery,
			listPendingKernelWakes,
		} = await import("@tedix/db/queries/kernel-do-storage");
		const scope = { organizationId, conversationId };
		const kv = this["ctx"].storage.kv;
		const key = inboxWakeReceiptKey(organizationId, conversationId);
		let receipt = kv.get<InboxWakeReceipt>(key);
		let rows = page;
		let failures = 0;
		if (!receipt) {
			receipt =
				(await findLegacyKernelWakeReceipt(context.db, {
					...scope,
					rowIds: rows.map((row) => row.id),
				})) ?? undefined;
			if (receipt) kv.put(key, receipt);
		}
		if (receipt) {
			const identity = { ...scope, runId: receipt.runId };
			const run = await getKernelRunForRecovery(context.db, {
				id: receipt.runId,
				organizationId,
			});
			if (run) {
				if (run.conversationId !== conversationId)
					throw new Error("Inbox wake receipt belongs to another conversation");
				const age = Date.now() - Date.parse(run.updatedAt);
				const stale = age >= KERNEL_TURN_WATCHDOG_SECONDS * 1_000;
				// The inbox intercept can mark the run complete before writing its
				// transcript. Recover a lost acknowledgment from the terminal event.
				if (run.status === "completed" || stale) {
					const { listKernelRuntimeEvents } =
						await import("@tedix/db/queries/kernel-runtime-events");
					const [completion] = await listKernelRuntimeEvents(context.db, {
						...identity,
						kind: "run.completed",
						limit: 1,
					});
					if (completion?.payload?.status === "completed") {
						await this["acknowledgeInboxWakeReceipt"](
							context,
							identity,
							heldInboxWakeChildRunIds(run.metadata),
						);
						return;
					}
				}
				if (this["turnAbortControllers"].has(receipt.runId)) return;
				if (run.status === "running" || run.status === "queued") {
					if (
						run.status === "queued" &&
						run.metadata?.routeRetryAt &&
						Date.parse(String(run.metadata.routeRetryAt)) <= Date.now()
					) {
						// Also recover when persistence won but scheduling the saved retry
						// was interrupted. redriveRoute claims the same run by status CAS.
						if (await this.redriveRoute(identity)) return;
					}
					if (stale) await this.failStuckTurn(identity);
					return;
				}
				// The cooldown doubles per failed turn and survives eviction, so a
				// conversation that keeps failing does not start a turn every scan.
				const cooldown = Math.min(
					INBOX_WAKE_RETRY_MS * 2 ** Math.min(receipt.failures ?? 0, 10),
					INBOX_WAKE_RETRY_MAX_MS,
				);
				if (run.status === "completed" ? !stale : age < cooldown) return;
				// A failed/abandoned turn releases the batch after its cooldown.
				failures = (receipt.failures ?? 0) + 1;
				receipt = undefined;
			} else {
				// The DO committed the receipt, but persist-first ingress did not
				// finish. Keep the run id and only replay still-pending receipt rows.
				rows = await listPendingKernelWakes(context.db, {
					organizationId,
					limit: INBOX_WAKE_BATCH,
					receipt: { conversationId, rowIds: receipt.rowIds },
				});
				if (rows.length === 0) {
					kv.delete(key);
					return;
				}
			}
		}
		if (!receipt) {
			// Rows held for an open parent wait out their backoff.
			const holds = kv.get<InboxWakeHolds>(
				inboxWakeHoldKey(organizationId, conversationId),
			);
			const now = Date.now();
			rows = rows.filter((row) => (holds?.[row.id]?.notBefore ?? 0) <= now);
			if (rows.length === 0) return;
		}
		const { readPersonalHomePage } = await import("./personal-home-pilot");
		rows = await readPersonalHomePage(
			context,
			scope,
			"wakes",
			conversationId,
			rows,
		);
		if (!receipt) {
			receipt = {
				runId: crypto.randomUUID(),
				rowIds: rows.map((row) => row.id),
				...(failures > 0 && { failures }),
			};
			kv.put(key, receipt);
		}
		const identity = { ...scope, runId: receipt.runId };
		const watchdogId = await this["armTurnWatchdog"](identity);
		const n = rows.length;
		const turnInput = await (
			await loadKernelTurnDelegation()
		).startKernelTurn(context, {
			...identity,
			content: `[System: ${n} delegated task${n === 1 ? "" : "s"} completed — summarize the results for the operator in this thread]`,
			source: "kernel.inboxWakeAlarm",
			metadata: {
				dispatchMode: "kernel-inbox-wake",
				kernelInboxRunIds: rows.map((row) => row.childRunId),
				kernelInboxQueuedAt: Object.fromEntries(
					rows.map((row) => [row.childRunId, row.queuedAt]),
				),
			},
		});
		await this.runPlannerStep({ ...turnInput, ingressWatchdogId: watchdogId });
	},

	/** Run SDK schedules before scanning the canonical inbox wake queue. */
	async alarm(this: KernelDO, runSdkAlarm: () => Promise<void>): Promise<void> {
		return withStore(this["env"], this["ctx"], async () => {
			let sdkAlarmError: unknown;
			const rethrowSdkAlarmError = () => {
				if (sdkAlarmError !== undefined) throw sdkAlarmError;
			};
			// Dispatch SDK callbacks first, including wakeKernelTimers. Kernel timers are named schedules in the lifecycle queue,
			// so SDK maintenance cannot overwrite an earlier inbox deadline. The no-op wake is retired before custom processing
			// below schedules its next deadline. Keep this boundary to also drain raw alarms persisted before the SDK migration.
			// A dispatch failure must not skip custom timers, and is rethrown after them.
			try {
				await runSdkAlarm();
			} catch (error) {
				sdkAlarmError = error;
				console.warn(
					"[kernel] super.alarm() schedule dispatch failed",
					{
						memoryLimitReset: isDurableObjectMemoryLimitReset(error),
					},
					kernelErrorMessage(error),
				);
			}
			await this["processBlockedDescendantAlarm"]();
			const context = await this["turnContext"]();
			// Resolve organizationId: prefer live state (set when a turn starts),
			// fall back to the DO's stable idFromName key which is the org UUID.
			const organizationId =
				this.state.organizationId ?? this["ctx"].id.name ?? null;
			if (!organizationId) {
				console.warn(
					"[inboxWake] alarm fired but no organizationId resolvable",
				);
				rethrowSdkAlarmError();
				return;
			}
			try {
				const { hasPendingKernelWake, listPendingKernelWakes } =
					await import("@tedix/db/queries/kernel-do-storage");
				const kv = this["ctx"].storage.kv;
				const after = kv.get<KernelWakeCursor>(INBOX_WAKE_CURSOR_KEY);
				const page = await listPendingKernelWakes(context.db, {
					organizationId,
					limit: INBOX_WAKE_BATCH,
					after,
				});
				const last = page.at(-1);
				if (page.length === INBOX_WAKE_BATCH && last) {
					// Advance even when every row in this page is parked or fails.
					await this["ensureStorageAlarm"](Date.now() + 1_000);
					kv.put(INBOX_WAKE_CURSOR_KEY, {
						queuedAt: last.queuedAt,
						id: last.id,
					});
				} else {
					if (
						last ||
						(after && (await hasPendingKernelWake(context.db, organizationId)))
					)
						await this["ensureStorageAlarm"](Date.now() + INBOX_WAKE_RETRY_MS);
					if (after) kv.delete(INBOX_WAKE_CURSOR_KEY);
				}
				const byConversation = new Map<string, KernelWakeQueue[]>();
				for (const row of page) {
					const list = byConversation.get(row.parentConversationId) ?? [];
					list.push(row);
					byConversation.set(row.parentConversationId, list);
				}
				for (const [conversationId, rows] of byConversation) {
					try {
						await this["processInboxWakeConversation"](
							context,
							organizationId,
							conversationId,
							rows,
						);
					} catch (error) {
						if (isDurableObjectMemoryLimitReset(error)) throw error;
						console.warn(
							"[inboxWake] alarm turn injection failed",
							{ conversationId, count: rows.length },
							kernelErrorMessage(error),
						);
					}
				}
			} catch (error) {
				if (isDurableObjectMemoryLimitReset(error)) {
					console.warn(
						"[inboxWake] alarm drain hit Durable Object memory limit reset",
						kernelErrorMessage(error),
					);
					throw error;
				}
				console.warn(
					"[inboxWake] alarm drain failed",
					kernelErrorMessage(error),
				);
			}
			rethrowSdkAlarmError();
		});
	},

	/**
	 * Called at the end of a successful kernel turn to arm a stranded wake alarm if one was deferred while the turn was
	 * running. Called by `processTurn` after the turn body completes — the stranded flag and conversationId are read from
	 * DO storage, then cleared. If the flag is set, an alarm at now+500ms is scheduled so the queued completions are
	 * processed shortly after the parent turn ends.
	 */
	async onTurnEnded(this: KernelDO, conversationId: string): Promise<void> {
		return withStore(this["env"], this["ctx"], async () => {
			try {
				const stranded = await this["ctx"].storage.get<boolean>(
					INBOX_WAKE_STRANDED_KEY,
				);
				const strandedConv = await this["ctx"].storage.get<string>(
					INBOX_WAKE_STRANDED_CONV_KEY,
				);
				if (!stranded || strandedConv !== conversationId) return;
				// Clear the stranded flag.
				await this["ctx"].storage.delete(INBOX_WAKE_STRANDED_KEY);
				await this["ctx"].storage.delete(INBOX_WAKE_STRANDED_CONV_KEY);
				// Schedule the wake alarm at now+500ms.
				await this["ensureStorageAlarm"](
					Date.now() + INBOX_WAKE_STRANDED_DELAY_MS,
				);
			} catch (error) {
				console.warn(
					"[inboxWake] onTurnEnded failed",
					kernelErrorMessage(error),
				);
			}
		});
	},
};
