import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { failureLog } from "./runtime-event-outbox-log";

/** DO-storage prefix for ledger events awaiting durable publication. */
export const LEDGER_OUTBOX_PREFIX = "ledger-outbox:";
const BLOCKED_PREFIX = "ledger-delivery-blocked:";
/** DO-storage prefix for tool calls whose completion is not yet durable. */
const OPEN_CALL_PREFIX = "ledger-open-call:";
const OUTBOX_PAGE_SIZE = 8;
/** Spacing between outbox redrive sweeps (seconds). */
export const LEDGER_OUTBOX_REDRIVE_SECONDS = 300;
/**
 * Spacing once every queued row has used up its attempts, such as a paused
 * tedi whose events the API refuses. The rows stay queued and are still retried.
 */
export const LEDGER_OUTBOX_EXHAUSTED_REDRIVE_SECONDS = 3600;
/** Terminal attempts before an explicit exhausted alert; evidence stays queued. */
const LEDGER_OUTBOX_MAX_REDRIVES = 24;
/**
 * Observational attempts before an explicit exhausted alert. Exhausted rows remain
 * recoverable, retried once per scheduled sweep; terminals remain fenced behind them.
 */
export const OBSERVATIONAL_MAX_REDRIVES = 6;
/**
 * Ceiling on optional observations persisted while the API is unreachable.
 * Completed replies bypass this cap. Other overflow events are attempted in the
 * background without their payload in storage. An unresolved-delivery count is persisted
 * before such sends. Unconfirmed sends block terminal publication even after eviction.
 * Those markers require evidence repair before removal; execution must not replay.
 */
export const OBSERVATIONAL_PENDING_CAP = 256;

export interface LedgerOutboxEntry {
	event: TediRuntimeEvent;
	redrives: number;
	firstDroppedAt: number;
	class: "terminal" | "observational";
}

interface DeliveryBlocker {
	pending: number;
	unknownDelivery?: boolean;
}

/** Stable storage key; run filtering uses event.runId, never assumes an ID format. */
export function outboxKey(event: TediRuntimeEvent): string {
	return `${LEDGER_OUTBOX_PREFIX}${event.id ?? `${event.runId}:${event.sequence ?? 0}`}`;
}

/**
 * MCP (`<run>:tool.<n>.<phase>`) and native (`<run>:native-tool.<key>.<phase>`)
 * tool events share one call key. Durable Code Mode calls (`...:call:<seq>:<state>`)
 * legitimately stay open across evictions while paused and are not tracked.
 */
function toolCallKey(event: TediRuntimeEvent): string | undefined {
	if (!["tool.started", "tool.completed", "tool.failed"].includes(event.kind))
		return undefined;
	return /^(.+)\.(started|completed|failed)$/.exec(event.id ?? "")?.[1];
}

function interruptedFailure(
	started: TediRuntimeEvent,
	call: string,
): TediRuntimeEvent {
	const payload = (started.payload ?? {}) as Record<string, unknown>;
	return {
		...started,
		id: `${call}.failed`,
		kind: "tool.failed",
		...(started.sequence !== undefined && { sequence: started.sequence + 1 }),
		payload: {
			...(payload.surface !== undefined && { surface: payload.surface }),
			name: payload.name,
			error:
				"Interrupted: the runtime restarted before this tool call finished.",
			interrupted: true,
		},
		createdAt: new Date().toISOString(),
	} as TediRuntimeEvent;
}

export class RuntimeEventOutboxQueue {
	private readonly blockedRuns = new Set<string>();
	private readonly markerQueues = new Map<string, Promise<void>>();

	constructor(private readonly storage: DurableObjectStorage) {}

	get(key: string): Promise<LedgerOutboxEntry | undefined> {
		return this.storage.get<LedgerOutboxEntry>(key, { noCache: true });
	}

	remove(key: string): Promise<boolean> {
		return this.storage.delete(key);
	}

	/** Event IDs need not include runId. Scan without caching payloads. */
	async *entries(runId?: string) {
		let startAfter: string | undefined;
		for (;;) {
			const page = await this.storage.list<LedgerOutboxEntry>({
				prefix: LEDGER_OUTBOX_PREFIX,
				startAfter,
				limit: OUTBOX_PAGE_SIZE,
				noCache: true,
			});
			for (const [key, entry] of page) {
				startAfter = key;
				if (runId === undefined || entry.event.runId === runId)
					yield [key, entry] as const;
			}
			if (page.size < OUTBOX_PAGE_SIZE) return;
		}
	}

	async *redriveEntries(runId?: string) {
		let hasTerminal = false;
		for await (const row of this.entries(runId)) {
			if (row[1].class === "observational") yield row;
			else hasTerminal = true;
		}
		// Keep observations ahead of terminals even when they span pages.
		if (hasTerminal) {
			for await (const row of this.entries(runId)) {
				if (row[1].class === "terminal") yield row;
			}
		}
	}

	async hasPending(): Promise<boolean> {
		const pending = await this.storage.list({
			prefix: LEDGER_OUTBOX_PREFIX,
			limit: 1,
			noCache: true,
		});
		return pending.size > 0;
	}

	/** Returns whether the row has now used up its attempts. */
	async recordFailedRedrive(
		key: string,
		entry: LedgerOutboxEntry,
		error: unknown,
	): Promise<boolean> {
		const redrives = entry.redrives + 1;
		const observational = entry.class === "observational";
		const budget = observational
			? OBSERVATIONAL_MAX_REDRIVES
			: LEDGER_OUTBOX_MAX_REDRIVES;
		if (redrives === budget) {
			console.error(
				JSON.stringify({
					_tr: observational
						? "ledger_observational_exhausted"
						: "ledger_terminal_exhausted",
					kind: entry.event.kind,
					tediId: entry.event.tediId,
					runId: entry.event.runId,
					redrives,
					firstDroppedAt: entry.firstDroppedAt,
					exception: exceptionTopology(error),
				}),
			);
		}
		await this.storage.put<LedgerOutboxEntry>(
			key,
			{ ...entry, redrives: Math.min(redrives, budget) },
			{ noCache: true },
		);
		return redrives >= budget;
	}

	async closeInterruptedCalls(persisted: Set<string>): Promise<void> {
		for (;;) {
			const page = await this.storage.list<TediRuntimeEvent>({
				prefix: OPEN_CALL_PREFIX,
				limit: OUTBOX_PAGE_SIZE,
				noCache: true,
			});
			for (const [openKey, started] of page) {
				const call = openKey.slice(OPEN_CALL_PREFIX.length);
				const [completed, failed] = await Promise.all([
					this.storage.get(`${LEDGER_OUTBOX_PREFIX}${call}.completed`),
					this.storage.get(`${LEDGER_OUTBOX_PREFIX}${call}.failed`),
				]);
				if (!completed && !failed) {
					const event = interruptedFailure(started, call);
					const key = outboxKey(event);
					await Promise.all([
						this.storage.put<LedgerOutboxEntry>(
							key,
							{
								event,
								redrives: 0,
								firstDroppedAt: Date.now(),
								class: "observational",
							},
							{ noCache: true },
						),
						this.storage.delete(openKey),
					]);
					persisted.add(key);
					console.warn(
						JSON.stringify({
							_tr: "ledger_tool_call_interrupted",
							tediId: started.tediId,
							runId: started.runId,
						}),
					);
				} else await this.storage.delete(openKey);
			}
			if (page.size < OUTBOX_PAGE_SIZE) return;
		}
	}

	async persistEvent(
		key: string,
		event: TediRuntimeEvent,
		lane: "terminal" | "observational",
	): Promise<void> {
		try {
			const call = lane === "observational" ? toolCallKey(event) : undefined;
			const openKey = call && `${OPEN_CALL_PREFIX}${call}`;
			// The publisher already holds this payload. Do not keep another
			// copy in the storage cache after the write lands. Writes issued
			// without an await between them commit together.
			await Promise.all([
				this.storage.put<LedgerOutboxEntry>(
					key,
					{ event, redrives: 0, firstDroppedAt: Date.now(), class: lane },
					{ noCache: true },
				),
				openKey &&
					(event.kind === "tool.started"
						? this.storage.put(openKey, event, { noCache: true })
						: this.storage.delete(openKey)),
			]);
		} catch (error) {
			console.warn(
				JSON.stringify({
					...failureLog(
						error,
						"ledger_outbox_persist_failed",
						"ledger_outbox_persist_interrupted",
					),
					component: "tedi-runtime",
					tediId: event.tediId,
					runId: event.runId,
					kind: event.kind,
					delivery:
						lane === "terminal"
							? "not_queued"
							: "background_without_durability",
					exception: exceptionTopology(error),
				}),
			);
			throw error;
		}
	}

	async confirmUndurableDelivery(event: TediRuntimeEvent): Promise<void> {
		const call = toolCallKey(event);
		if (call && event.kind !== "tool.started")
			await this.storage.delete(`${OPEN_CALL_PREFIX}${call}`).catch(() => {});
		await this.updateBlocked(event, -1);
	}

	getBlocker(runId: string): Promise<DeliveryBlocker | undefined> {
		return this.storage.get<DeliveryBlocker>(`${BLOCKED_PREFIX}${runId}`);
	}

	isBlockedInMemory(runId: string): boolean {
		return this.blockedRuns.has(runId);
	}

	async hasBlocker(runId?: string): Promise<boolean> {
		return runId
			? this.blockedRuns.has(runId) || Boolean(await this.getBlocker(runId))
			: this.blockedRuns.size > 0 ||
					(await this.storage.list({ prefix: BLOCKED_PREFIX, limit: 1 })).size >
						0;
	}

	/** Reserve lost/unknown delivery before a non-durable send, including eviction. */
	updateBlocked(event: TediRuntimeEvent, delta: 1 | -1): Promise<void> {
		const runId = event.runId ?? "";
		return this.serializeMarker(runId, async () => {
			const key = `${BLOCKED_PREFIX}${runId}`;
			try {
				const marker = await this.getBlocker(runId);
				const pending = Math.max(0, (marker?.pending ?? 0) + delta);
				if (pending > 0 || marker?.unknownDelivery)
					await this.storage.put(key, {
						...marker,
						pending,
						reason: "observational_delivery_unknown",
						at: Date.now(),
					});
				else await this.storage.delete(key);
			} catch {
				// No durable proof can be manufactured during a storage failure.
				this.blockedRuns.add(runId);
				console.error(
					JSON.stringify({
						_tr: "ledger_delivery_blocked",
						runId,
						tediId: event.tediId,
						reason: "marker_storage_unavailable",
					}),
				);
			}
		});
	}

	/** Persist an in-memory blocker before a terminal can survive this isolate. */
	persistBlocker(runId: string): Promise<void> {
		return this.serializeMarker(runId, async () => {
			const key = `${BLOCKED_PREFIX}${runId}`;
			const marker = await this.getBlocker(runId);
			await this.storage.put(key, {
				...marker,
				pending: Math.max(1, marker?.pending ?? 0),
				unknownDelivery: true,
				reason: "marker_storage_unavailable",
				at: Date.now(),
			});
		});
	}

	private async serializeMarker(
		runId: string,
		operation: () => Promise<void>,
	): Promise<void> {
		const previous = this.markerQueues.get(runId) ?? Promise.resolve();
		const update = previous.catch(() => {}).then(operation);
		this.markerQueues.set(runId, update);
		await update;
		if (this.markerQueues.get(runId) === update)
			this.markerQueues.delete(runId);
	}
}
