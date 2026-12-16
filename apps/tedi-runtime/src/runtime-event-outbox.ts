/**
 * Durable outbox for cognitive-runtime ledger events.
 *
 * Two lanes share one DO-storage queue and one redrive sweep:
 *
 * - **observational** (`publish`) — completed assistant replies, `step.completed`,
 *   `tool.started`, `tool.completed`, `tool.failed`. These used to be `await`ed straight
 *   through to `platform.recordRuntimeEvent(...)` on the model/tool hot path,
 *   where each write took about a second and several ran
 *   sequentially inside a single answer. They are now persisted locally first
 *   (a DO-storage put, sub-millisecond) and published to the API in the
 *   background, so the next model step or tool call starts immediately.
 * - **terminal** (`enqueueTerminal`) — `run.completed` / `run.failed` /
 *   `run.canceled`. Terminal publication persists first and waits for the run
 *   observations; legacy mirror fallback uses the same queue. Exhausted rows
 *   remain recoverable with a `ledger_terminal_exhausted` alert.
 *
 * Bare fire-and-forget was rejected: an evicted isolate would lose the
 * evidence. Persisting first means the redrive sweep recovers anything the
 * background publish did not finish.
 *
 * `flush(runId)` reports whether the visibility barrier drained. Kernel reads a child
 * run's `tool.completed` rows to reconstruct its answer
 * (`apps/api/src/rpc/routers/kernel/child-run-reads.ts`), so "run.completed is
 * visible" must still imply "this run's observational events are visible".
 * `onLedgerMirror` drains the run before writing the lifecycle chain.
 *
 * Every write is idempotent server-side — the API conflicts-do-nothing on
 * `runtimeEventId(tediId, runId, sequence)` — so a redrive after a partial
 * success is safe.
 *
 * A deploy or memory-limit reset discards the isolate mid-call: its pending
 * puts and background sends are lost and nothing in it can persist more. A
 * durable `tool.started` therefore writes an open-call record beside its row,
 * removed once the matching completion is durable or confirmed. The first
 * hydration of the next isolate, before it persists anything itself, closes every
 * remaining record with a `tool.failed` under the call's deterministic failure
 * id. Other observations of a discarded attempt (`context.injected`,
 * `approval.resolved`) are not owed: the replayed run emits its own.
 */

import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	type DerivedRuntimeEventSink,
	K2PublishError,
} from "./k2-derived-events";
import { runtimeFailureClasses } from "./runtime-failure-log";

/** DO-storage prefix for ledger events awaiting durable publication. */
export const LEDGER_OUTBOX_PREFIX = "ledger-outbox:";
const BLOCKED_PREFIX = "ledger-delivery-blocked:";
/** DO-storage prefix for tool calls whose completion is not yet durable. */
export const OPEN_CALL_PREFIX = "ledger-open-call:";
const OUTBOX_PAGE_SIZE = 8;
/** Spacing between outbox redrive sweeps (seconds). */
export const LEDGER_OUTBOX_REDRIVE_SECONDS = 300;
/** Terminal attempts before an explicit exhausted alert; evidence stays queued. */
export const LEDGER_OUTBOX_MAX_REDRIVES = 24;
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
	/**
	 * Absent means terminal — entries persisted before the observational lane
	 * existed carry no class and must keep the long terminal budget.
	 */
	class?: "terminal" | "observational";
}

export interface RuntimeEventSink {
	recordRuntimeEvent(event: TediRuntimeEvent): Promise<unknown>;
}

export interface RuntimeEventOutboxDeps {
	storage: DurableObjectStorage;
	/** Keeps a background publish alive past the call that started it. */
	waitUntil(promise: Promise<unknown>): void;
	/** Resolved lazily — a cold DO may not have a platform client yet. */
	platform(): Promise<RuntimeEventSink | null>;
	/**
	 * Optional derivative sink. It is invoked only after the canonical API/D1
	 * write succeeds and never participates in ledger delivery or settlement.
	 */
	derivedEvents?: DerivedRuntimeEventSink;
	/** Called once a run's terminal event is durable; must not throw. */
	onTerminal?(runId: string): Promise<void>;
	/** Arms the DO's `redriveLedgerOutbox` scheduled sweep (idempotent). */
	scheduleRedrive(): Promise<void>;
}

/** Bounded, payload-free operator view of one exact run's delivery state. */
export interface RuntimeEventOutboxRunSnapshot {
	runId: string;
	observational: number;
	terminal: number;
	kinds: Record<string, number>;
	oldestPendingAgeMs: number | null;
	maxRedrives: number;
	blockedPending: number;
	blockedInMemory: boolean;
	inFlight: number;
	redriveActive: boolean;
}

/** Stable storage key; run filtering uses event.runId, never assumes an ID format. */
export function outboxKey(event: TediRuntimeEvent): string {
	return `${LEDGER_OUTBOX_PREFIX}${event.id ?? `${event.runId}:${event.sequence ?? 0}`}`;
}

function isTerminal(event: TediRuntimeEvent): boolean {
	return ["run.completed", "run.failed", "run.canceled"].includes(event.kind);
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

function budgetFor(entry: LedgerOutboxEntry): number {
	return entry.class === "observational"
		? OBSERVATIONAL_MAX_REDRIVES
		: LEDGER_OUTBOX_MAX_REDRIVES;
}

/** Every queued row that reaches the API logs once, so a failed publish can be matched to its recovery. */
function logRedriven(entry: LedgerOutboxEntry, via: "flush" | "sweep"): void {
	console.log(
		JSON.stringify({
			_tr: "ledger_outbox_redriven",
			via,
			kind: entry.event.kind,
			tediId: entry.event.tediId,
			runId: entry.event.runId,
			redrives: entry.redrives + 1,
		}),
	);
}

/**
 * Cloudflare retired this object (deploy or memory limit) while the write was
 * in flight. Nothing more can be stored or sent from this isolate; the turn is
 * re-entered on a fresh one and durable rows are swept there. Logged apart
 * from genuine storage or API failures so those stay visible.
 */
const ISOLATE_RESET_CLASSES: ReadonlySet<string> = new Set([
	"reset because its code was updated",
	"exceeded its memory limit",
	"storage caused object to be reset",
]);

function failureLog(
	error: unknown,
	failed: string,
	interrupted: string,
): { _tr: string; messageClass?: string[]; exceptionNames?: string[] } {
	const classes = runtimeFailureClasses(error);
	const reset = classes.messageClass?.some((c) => ISOLATE_RESET_CLASSES.has(c));
	return { _tr: reset ? interrupted : failed, ...classes };
}

function rpcStatus(error: unknown): { status?: number } {
	try {
		const status = (error as { status?: unknown } | null)?.status;
		return typeof status === "number" ? { status } : {};
	} catch {
		return {};
	}
}

export class RuntimeEventOutbox {
	/** In-flight background publishes, keyed by storage key, for `flush`. */
	private readonly inflight = new Map<string, Promise<void>>();
	private readonly inflightRuns = new Map<string, string | undefined>();
	/** Keys this isolate persisted and has not yet confirmed published. */
	private readonly persisted = new Set<string>();
	/** One saturation line per episode — an outage would otherwise log per step. */
	private saturated = false;
	private hydrated: Promise<void> | undefined;
	private readonly blockedRuns = new Set<string>();
	private redriving: Promise<boolean> | undefined;
	private readonly runQueues = new Map<string, Promise<unknown>>();
	private publishDerivedAfterCanonical(event: TediRuntimeEvent): void {
		if (!this.deps.derivedEvents) return;
		const publish = Promise.resolve()
			.then(() => this.deps.derivedEvents?.publish(event))
			.catch((error) => {
				console.warn(
					JSON.stringify({
						_tr: "k2_derived_event_publish_failed",
						tediId: event.tediId,
						runId: event.runId,
						eventId: event.id,
						sequence: event.sequence ?? null,
						kind: event.kind,
						exception: exceptionTopology(error),
						...(error instanceof K2PublishError && {
							k2Error: error.message,
							retryable: error.retryable,
							attempts: error.attempts,
						}),
					}),
				);
			});
		try {
			this.deps.waitUntil(publish);
		} catch {
			// K2 is a derivative analytics lane. A host without waitUntil must not
			// turn it into a gate on the canonical D1 ledger.
		}
	}
	/** Read-only diagnostic; never redrives, publishes, or exposes event payloads. */
	async inspectRun(runId: string): Promise<RuntimeEventOutboxRunSnapshot> {
		const marker = await this.deps.storage.get<{
			pending: number;
			unknownDelivery?: boolean;
		}>(`${BLOCKED_PREFIX}${runId}`);
		let observational = 0;
		let terminal = 0;
		let oldestPendingAt: number | null = null;
		let maxRedrives = 0;
		const kinds: Record<string, number> = {};
		for await (const [, entry] of this.entries(runId)) {
			if (entry.class === "observational") observational++;
			else terminal++;
			kinds[entry.event.kind] = (kinds[entry.event.kind] ?? 0) + 1;
			if (Number.isFinite(entry.firstDroppedAt))
				oldestPendingAt =
					oldestPendingAt === null
						? entry.firstDroppedAt
						: Math.min(oldestPendingAt, entry.firstDroppedAt);
			maxRedrives = Math.max(maxRedrives, entry.redrives);
		}
		return {
			runId,
			observational,
			terminal,
			kinds,
			oldestPendingAgeMs:
				oldestPendingAt === null
					? null
					: Math.max(0, Date.now() - oldestPendingAt),
			maxRedrives,
			blockedPending: Math.max(
				marker?.unknownDelivery ? 1 : 0,
				marker?.pending ?? 0,
			),
			blockedInMemory: this.blockedRuns.has(runId),
			inFlight: [...this.inflightRuns.values()].filter((id) => id === runId)
				.length,
			redriveActive: Boolean(this.redriving),
		};
	}
	private serialize<T>(runId: string, operation: () => Promise<T>): Promise<T> {
		const prior = this.runQueues.get(runId) ?? Promise.resolve();
		const next = prior.catch(() => {}).then(operation);
		this.runQueues.set(runId, next);
		void next
			.finally(() => {
				if (this.runQueues.get(runId) === next) this.runQueues.delete(runId);
			})
			.catch(() => {});
		return next;
	}

	/** Legacy storage keys need not include runId. Scan without caching payloads. */
	private async *entries(runId?: string) {
		let startAfter: string | undefined;
		for (;;) {
			const page = await this.deps.storage.list<LedgerOutboxEntry>({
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

	/**
	 * Runs before this isolate persists any observation, so every open-call
	 * record found here belongs to a discarded isolate.
	 */
	private async hydrate(): Promise<void> {
		this.hydrated ??= (async () => {
			for await (const [key] of this.entries()) this.persisted.add(key);
			await this.closeInterruptedCalls();
		})().catch((error) => {
			this.hydrated = undefined;
			throw error;
		});
		await this.hydrated;
	}

	private async closeInterruptedCalls(): Promise<void> {
		for (;;) {
			const page = await this.deps.storage.list<TediRuntimeEvent>({
				prefix: OPEN_CALL_PREFIX,
				limit: OUTBOX_PAGE_SIZE,
				noCache: true,
			});
			for (const [openKey, started] of page) {
				const call = openKey.slice(OPEN_CALL_PREFIX.length);
				const [completed, failed] = await Promise.all([
					this.deps.storage.get(`${LEDGER_OUTBOX_PREFIX}${call}.completed`),
					this.deps.storage.get(`${LEDGER_OUTBOX_PREFIX}${call}.failed`),
				]);
				if (!completed && !failed) {
					const event = interruptedFailure(started, call);
					const key = outboxKey(event);
					await Promise.all([
						this.deps.storage.put<LedgerOutboxEntry>(
							key,
							{
								event,
								redrives: 0,
								firstDroppedAt: Date.now(),
								class: "observational",
							},
							{ noCache: true },
						),
						this.deps.storage.delete(openKey),
					]);
					this.persisted.add(key);
					console.warn(
						JSON.stringify({
							_tr: "ledger_tool_call_interrupted",
							tediId: started.tediId,
							runId: started.runId,
						}),
					);
				} else await this.deps.storage.delete(openKey);
			}
			if (page.size < OUTBOX_PAGE_SIZE) return;
		}
	}

	private readonly markerQueues = new Map<string, Promise<void>>();
	/** Reserve lost/unknown delivery before a non-durable send, including eviction. */
	private async updateBlocked(
		event: TediRuntimeEvent,
		delta: 1 | -1,
	): Promise<void> {
		const run = event.runId ?? "";
		const previous = this.markerQueues.get(run) ?? Promise.resolve();
		const update = previous
			.catch(() => {})
			.then(async () => {
				const key = `${BLOCKED_PREFIX}${run}`;
				try {
					const marker = await this.deps.storage.get<{
						pending: number;
						unknownDelivery?: boolean;
					}>(key);
					const pending = Math.max(0, (marker?.pending ?? 0) + delta);
					if (pending > 0 || marker?.unknownDelivery)
						await this.deps.storage.put(key, {
							...marker,
							pending,
							reason: "observational_delivery_unknown",
							at: Date.now(),
						});
					else await this.deps.storage.delete(key);
				} catch {
					// No durable proof can be manufactured during a storage failure.
					this.blockedRuns.add(run);
					console.error(
						JSON.stringify({
							_tr: "ledger_delivery_blocked",
							runId: run,
							tediId: event.tediId,
							reason: "marker_storage_unavailable",
						}),
					);
				}
			});
		this.markerQueues.set(run, update);
		await update;
		if (this.markerQueues.get(run) === update) this.markerQueues.delete(run);
	}

	/** Completed replies must survive delivery failure and precede the run terminal. */
	orderedSink<T extends RuntimeEventSink>(platform: T): T {
		return new Proxy(platform, {
			get: (target, property) => {
				if (property === "recordRuntimeEvent")
					return (event: TediRuntimeEvent) =>
						isTerminal(event)
							? this.publishTerminal(event)
							: event.kind === "message.completed"
								? this.publish(event)
								: target.recordRuntimeEvent(event);
				return Reflect.get(target, property, target);
			},
		});
	}

	/** Persist before attempting delivery; an unavailable observation never loses its terminal. */
	async publishTerminal(event: TediRuntimeEvent): Promise<void> {
		return this.serialize(event.runId ?? "", () => this.deliverTerminal(event));
	}

	private async deliverTerminal(event: TediRuntimeEvent): Promise<void> {
		await this.persistTerminal(event);
		// Try the immediate delivery before relying on the delayed scheduler. A
		// transient schedule failure must not strand a terminal whose API is up.
		// The mirror already made one full observational flush before seq 0; do
		// not repeat every failed API write after seq 2 while Home waits to settle.
		if (!(await this.flush(event.runId, false))) {
			await this.deps.scheduleRedrive();
			return;
		}
		const platform = await this.deps.platform();
		if (!platform) {
			await this.deps.scheduleRedrive();
			return;
		}
		try {
			await platform.recordRuntimeEvent(event);
			this.publishDerivedAfterCanonical(event);
			await this.deps.storage.delete(outboxKey(event));
			this.persisted.delete(outboxKey(event));
		} catch {
			// The event is durable; schedule its redrive only after the immediate
			// send failed. Never replay execution to repair an observation.
			await this.deps.scheduleRedrive();
		}
	}

	constructor(private readonly deps: RuntimeEventOutboxDeps) {}

	/**
	 * Observational lane. Returns as soon as the event is durable locally; the
	 * remote write runs in the background. Never throws into a turn.
	 */
	async publish(event: TediRuntimeEvent): Promise<void> {
		return this.serialize(event.runId ?? "", () =>
			this.publishObservation(event),
		);
	}

	private async publishObservation(event: TediRuntimeEvent): Promise<void> {
		const key = outboxKey(event);
		const hydrated = await this.hydrate().then(
			() => true,
			() => false,
		);
		let durable = false;
		if (
			hydrated &&
			(event.kind === "message.completed" ||
				this.persisted.has(key) ||
				this.persisted.size < OBSERVATIONAL_PENDING_CAP)
		) {
			this.persisted.add(key); // Reserve before await, across concurrent runs.
			try {
				await this.persistEvent(key, event, "observational");
				this.persisted.add(key);
				durable = true;
			} catch {
				this.persisted.delete(key);
			}
		} else if (hydrated && !this.saturated) {
			this.saturated = true;
			console.warn(
				JSON.stringify({
					_tr: "ledger_outbox_saturated",
					tediId: event.tediId,
					runId: event.runId,
					kind: event.kind,
					pending: this.persisted.size,
				}),
			);
		}
		if (durable) this.saturated = false;
		else await this.updateBlocked(event, 1);
		this.start(event, key, durable);
	}

	/**
	 * Terminal lane: persist and let the scheduled sweep carry it. No immediate
	 * background attempt — the caller already exhausted its in-process retries,
	 * so an instant retry would only repeat a fresh failure.
	 */
	async enqueueTerminal(event: TediRuntimeEvent): Promise<void> {
		return this.serialize(event.runId ?? "", async () => {
			await this.persistTerminal(event);
			await this.deps.scheduleRedrive();
		});
	}

	private async persistTerminal(event: TediRuntimeEvent): Promise<void> {
		const runId = event.runId ?? "";
		if (this.blockedRuns.has(runId)) {
			// Storage may recover after both an observation and its blocker failed.
			// Persist the blocker before a terminal can survive this isolate.
			const previous = this.markerQueues.get(runId) ?? Promise.resolve();
			const update = previous
				.catch(() => {})
				.then(async () => {
					const markerKey = `${BLOCKED_PREFIX}${runId}`;
					const marker = await this.deps.storage.get<{ pending: number }>(
						markerKey,
					);
					await this.deps.storage.put(markerKey, {
						...marker,
						pending: Math.max(1, marker?.pending ?? 0),
						unknownDelivery: true,
						reason: "marker_storage_unavailable",
						at: Date.now(),
					});
				});
			this.markerQueues.set(runId, update);
			await update;
			if (this.markerQueues.get(runId) === update)
				this.markerQueues.delete(runId);
		}
		const key = outboxKey(event);
		await this.persistEvent(key, event, "terminal");
		this.persisted.add(key);
		if (event.runId) await this.deps.onTerminal?.(event.runId);
	}

	private async persistEvent(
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
				this.deps.storage.put<LedgerOutboxEntry>(
					key,
					{ event, redrives: 0, firstDroppedAt: Date.now(), class: lane },
					{ noCache: true },
				),
				openKey &&
					(event.kind === "tool.started"
						? this.deps.storage.put(openKey, event, { noCache: true })
						: this.deps.storage.delete(openKey)),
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

	/** Recover a missing alarm without publishing evidence on the startup path. */
	async ensureRedrive(): Promise<void> {
		await this.hydrate();
		const pending = await this.deps.storage.list({
			prefix: LEDGER_OUTBOX_PREFIX,
			limit: 1,
			noCache: true,
		});
		if (pending.size > 0) await this.deps.scheduleRedrive();
	}

	/**
	 * Visibility barrier. Awaits this isolate's in-flight publishes, then makes
	 * one immediate attempt at anything still persisted for the run. False means
	 * evidence remains unavailable: terminal callers must use publishTerminal.
	 */
	async flush(runId?: string, retry = true): Promise<boolean> {
		const waiting = [...this.inflight.entries()]
			.filter(([key]) => !runId || this.inflightRuns.get(key) === runId)
			.map(([, promise]) => promise);
		if (waiting.length > 0) await Promise.allSettled(waiting);
		// A cold isolate closes interrupted calls before any terminal is visible.
		if (
			!(await this.hydrate().then(
				() => true,
				() => false,
			))
		) {
			await this.deps.scheduleRedrive();
			return false;
		}

		let platform: RuntimeEventSink | null | undefined;
		let remaining = false;
		for await (const [key, entry] of this.entries(runId || undefined)) {
			// The terminal lane owns its own retry schedule; a flush must not burn
			// its budget or block a settle behind a degraded API.
			if (entry.class !== "observational") continue;
			if (retry) platform ??= await this.deps.platform();
			if (!platform) {
				remaining = true;
				break;
			}
			try {
				await platform.recordRuntimeEvent(entry.event);
				this.publishDerivedAfterCanonical(entry.event);
				await this.deps.storage.delete(key);
				this.persisted.delete(key);
				logRedriven(entry, "flush");
			} catch {
				remaining = true;
			}
		}
		if (remaining) {
			await this.deps.scheduleRedrive();
			return false;
		}
		return runId
			? !this.blockedRuns.has(runId) &&
					!(await this.deps.storage.get(`${BLOCKED_PREFIX}${runId}`))
			: this.blockedRuns.size === 0 &&
					(await this.deps.storage.list({ prefix: BLOCKED_PREFIX, limit: 1 }))
						.size === 0;
	}

	/**
	 * Scheduled sweep over both lanes. Returns true when entries remain, so the
	 * caller re-arms the schedule.
	 */
	async redrive(): Promise<boolean> {
		this.redriving ??= this.redriveOnce().finally(() => {
			this.redriving = undefined;
		});
		return this.redriving;
	}

	/** Restore only the original run's queued evidence before acknowledging a replay. */
	async redriveRun(runId: string): Promise<boolean> {
		return this.redriveOnce(runId);
	}

	private async redriveOnce(runId?: string): Promise<boolean> {
		if (
			!(await this.hydrate().then(
				() => true,
				() => false,
			))
		)
			return true;
		let platform: RuntimeEventSink | undefined;
		let remaining = false;
		for await (const [key, pending] of this.redriveEntries(runId)) {
			platform ??= (await this.deps.platform()) ?? undefined;
			if (!platform) return true;
			const sink = platform;
			await this.serialize(pending.event.runId ?? "", async () => {
				const entry = await this.deps.storage.get<LedgerOutboxEntry>(key, {
					noCache: true,
				});
				if (!entry) return;
				if (
					entry.class !== "observational" &&
					!(await this.flush(entry.event.runId, false))
				) {
					remaining = true;
					return;
				}
				try {
					await sink.recordRuntimeEvent(entry.event);
					this.publishDerivedAfterCanonical(entry.event);
					await this.deps.storage.delete(key);
					this.persisted.delete(key);
					logRedriven(entry, "sweep");
				} catch (err) {
					const redrives = entry.redrives + 1;
					const budget = budgetFor(entry);
					if (redrives === budget) {
						console.error(
							JSON.stringify({
								_tr:
									entry.class === "observational"
										? "ledger_observational_exhausted"
										: "ledger_terminal_exhausted",
								kind: entry.event.kind,
								tediId: entry.event.tediId,
								runId: entry.event.runId,
								redrives,
								firstDroppedAt: entry.firstDroppedAt,
								exception: exceptionTopology(err),
							}),
						);
					}

					await this.deps.storage.put<LedgerOutboxEntry>(
						key,
						{ ...entry, redrives: Math.min(redrives, budget) },
						{ noCache: true },
					);
					remaining = true;
				}
			});
		}
		return remaining;
	}

	private async *redriveEntries(runId?: string) {
		let hasTerminal = false;
		for await (const row of this.entries(runId)) {
			if (row[1].class === "observational") yield row;
			else hasTerminal = true;
		}
		// Keep observations ahead of terminals even when they span pages.
		if (hasTerminal) {
			for await (const row of this.entries(runId)) {
				if (row[1].class !== "observational") yield row;
			}
		}
	}

	/** Fire the background publish and register it for `flush`. */
	private start(event: TediRuntimeEvent, key: string, durable: boolean): void {
		const promise = this.send(event, key, durable).finally(() => {
			this.inflight.delete(key);
			this.inflightRuns.delete(key);
		});
		this.inflight.set(key, promise);
		this.inflightRuns.set(key, event.runId);
		try {
			this.deps.waitUntil(promise);
		} catch {
			// A host without a usable waitUntil still gets the write: `flush` awaits
			// the same promise and the sweep covers whatever it did not finish.
		}
	}

	/**
	 * `durable` says whether this event has a storage row backing it. When it
	 * does, success deletes the row and failure leaves it for the sweep. When it
	 * does not (storage put failed, or the isolate is saturated), this attempt is
	 * the only one the event gets.
	 */
	private async send(
		event: TediRuntimeEvent,
		key: string,
		durable: boolean,
	): Promise<void> {
		try {
			const platform = await this.deps.platform();
			if (!platform) {
				if (durable) await this.deps.scheduleRedrive();
				else
					console.error(
						JSON.stringify({
							_tr: "ledger_delivery_blocked",
							runId: event.runId,
							tediId: event.tediId,
							reason: "observational_delivery_unconfirmed",
						}),
					);
				return;
			}
			await platform.recordRuntimeEvent(event);
			this.publishDerivedAfterCanonical(event);
			if (durable) {
				await this.deps.storage.delete(key);
				this.persisted.delete(key);
			} else {
				const call = toolCallKey(event);
				if (call && event.kind !== "tool.started")
					await this.deps.storage
						.delete(`${OPEN_CALL_PREFIX}${call}`)
						.catch(() => {});
				await this.updateBlocked(event, -1);
			}
		} catch (err) {
			console.warn(
				JSON.stringify({
					...failureLog(
						err,
						"ledger_outbox_background_publish_failed",
						"ledger_outbox_background_publish_interrupted",
					),
					component: "tedi-runtime",
					kind: event.kind,
					tediId: event.tediId,
					runId: event.runId,
					durable,
					...rpcStatus(err),
					exception: exceptionTopology(err),
				}),
			);
			if (durable) await this.deps.scheduleRedrive().catch(() => {});
			else
				console.error(
					JSON.stringify({
						_tr: "ledger_delivery_blocked",
						runId: event.runId,
						tediId: event.tediId,
						reason: "observational_delivery_unconfirmed",
					}),
				);
		}
	}
}
