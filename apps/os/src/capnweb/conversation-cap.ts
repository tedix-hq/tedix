import { SteerHomeRunInputSchema } from "@tedix/api-contract/schemas/kernel-run-control";
import { type EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import { RpcTarget } from "capnweb";
import {
	CAPN_CONVERSATION_STREAM_ID,
	CAPN_MAX_CURSOR_RUNS,
	CAPN_MAX_LIVE_SUBSCRIPTIONS,
	type CapnCancelOutput,
	type CapnConversationApi,
	type CapnConversationSnapshot,
	type CapnEventFrame,
	type CapnRespondApprovalParams,
	type CapnStreamCursor,
	type CapnSubscriber,
} from "./contract";
import { CapnRequestError, enqueueRefusal } from "./request-error";
import {
	CancelReasonSchema,
	EnqueueInputSchema,
	NonEmptyStringSchema,
	parseCursor,
	parseOrThrow,
	RespondApprovalParamsSchema,
	type SafeParser,
} from "./session-input";
import type { SessionCore } from "./session-core";
import { SubscriptionCap } from "./subscription-cap";

/** Mutation timeout above the API's 25s inline-turn budget (KERNEL_TURN_SOFT_DEADLINE_MS), including cold starts. */
export const CAPN_CHAT_MUTATION_TIMEOUT_MS = 45_000;

export class ConversationCap extends RpcTarget implements CapnConversationApi {
	#core: SessionCore;
	#conversationId: string;

	readonly #maxMessageBytes: number;

	constructor(
		core: SessionCore,
		conversationId: string,
		maxMessageBytes: number,
	) {
		super();
		this.#core = core;
		this.#conversationId = conversationId;
		this.#maxMessageBytes = maxMessageBytes;
	}

	/**
	 * Durable events from `cursor`, plus the cursor to subscribe with next.
	 *
	 * A cursor is applied ONLY to the run it names: when the conversation has
	 * moved on to a different run, the client has seen none of it, so the read
	 * starts at 0. Absence of a cursor means the same thing for a first
	 * connection. Event-only by design — the transcript is served by
	 * `kernelRuntime/readMessages` on the oRPC path, and carrying it here cost
	 * an upstream round trip per reconnect that no client ever read.
	 *
	 * MEASUREMENT: this verb is the replay path — every reconnect and every
	 * liveness probe pays it. The client records its local replay metric, while
	 * the server emits one bounded structured record only when it actually
	 * serves events. Zero-event health probes stay silent.
	 */
	async snapshot(
		cursor?: CapnStreamCursor | null,
	): Promise<CapnConversationSnapshot> {
		this.#core.ensureLive();
		this.#core.takeToken();
		const resume = parseCursor(cursor);
		// The conversation lane is a cursor position, not a run: when it holds
		// the cursor's primary slot (the last frame the client received was a
		// no-run frame) the run anchor is the newest REAL position in
		// `resume.runs`, else the current run — never the sentinel itself,
		// which no run ledger can resolve.
		const resumePosition =
			resume === null
				? null
				: resume.runId === CAPN_CONVERSATION_STREAM_ID
					? (resume.runs?.find(
							(position) => position.runId !== CAPN_CONVERSATION_STREAM_ID,
						) ?? null)
					: resume;
		const runId =
			resumePosition?.runId ??
			(await this.#core.nextRunId(this.#conversationId, null));
		if (runId === null) {
			return {
				conversationId: this.#conversationId,
				runId: null,
				events: [],
				cursor: null,
				stream: null,
			};
		}
		// The cursor's own run is honored even when a newer run already exists:
		// finishing it is what makes the subsequent subscribe gap-free, and the
		// pump rolls forward from there. `resume === null` means offset 0 of the
		// current run — the first-connection case.
		const offset = resumePosition?.offset ?? 0;
		const page = await this.#core.readRunEventsPage(runId, offset, 0);
		const events: CapnEventFrame[] = page.events.map((event, index) => {
			const frameOffset = page.stream.offset + index;
			return {
				conversationId: this.#conversationId,
				runId,
				offset: frameOffset,
				nextOffset: frameOffset + 1,
				event,
			};
		});
		if (events.length > 0) {
			console.info("[capnweb] conversation snapshot replay served", {
				conversationId: this.#conversationId,
				runId,
				fromOffset: offset,
				nextOffset: page.stream.nextOffset,
				eventCount: events.length,
				closed: page.stream.closed,
			});
		}
		const positions = new Map(
			[...(resume?.runs ?? (resume === null ? [] : [resume]))]
				.reverse()
				.map((position) => [position.runId, position.offset]),
		);
		positions.delete(runId);
		positions.set(runId, page.stream.nextOffset);
		const runs = [...positions]
			.slice(-CAPN_MAX_CURSOR_RUNS)
			.reverse()
			.map(([positionRunId, positionOffset]) => ({
				runId: positionRunId,
				offset: positionOffset,
			}));
		return {
			conversationId: this.#conversationId,
			runId,
			events,
			cursor:
				runs.length > 1
					? { runId, offset: page.stream.nextOffset, runs }
					: { runId, offset: page.stream.nextOffset },
			stream: page.stream,
		};
	}

	/**
	 * Live tail from `cursor`, rolling forward across run boundaries. Returns a
	 * `SubscriptionCap`; disposing the stub (or calling `dispose()`) stops the
	 * loop deterministically.
	 */
	subscribe(
		callback: CapnSubscriber,
		cursor?: CapnStreamCursor | null,
	): SubscriptionCap {
		this.#core.ensureLive();
		this.#core.takeToken();
		const resume = parseCursor(cursor);
		if (typeof callback !== "function") {
			throw new CapnRequestError(
				"Invalid subscribe callback: expected a function stub",
			);
		}
		if (this.#core.subscriptions.size >= CAPN_MAX_LIVE_SUBSCRIPTIONS) {
			throw new CapnRequestError(
				`Subscription limit exceeded: at most ${CAPN_MAX_LIVE_SUBSCRIPTIONS} live subscriptions per session`,
			);
		}
		// Params stubs are implicitly disposed when this call returns; dup() so
		// the pump's retained copy outlives the subscribe() call (capnweb's
		// documented callback-retention rule). Local plain functions (tests)
		// have no dup and pass through.
		const retained =
			typeof callback.dup === "function" ? callback.dup() : callback;
		const subscription = new SubscriptionCap(
			this.#core,
			this.#conversationId,
			retained,
			resume,
		);
		// Register BEFORE the pump can end: a pump that disposes itself first
		// would otherwise leave a dead entry in the registry forever.
		this.#core.subscriptions.add(subscription);
		subscription.start();
		return subscription;
	}

	/**
	 * Record one Home turn via `kernelRuntime/enqueueMessage`. NEVER retried
	 * internally: an outcome-unknown failure surfaces to the caller, who owns
	 * `idempotencyKey` and decides whether to re-send. A refusal the API wrote
	 * for the caller crosses with its reason (see `enqueueRefusal`).
	 */
	async enqueue(
		input: unknown,
		idempotencyKey: string,
	): Promise<EnqueueHomeMessageOutput> {
		this.#core.ensureLive();
		this.#core.takeToken();
		const key = parseOrThrow(
			NonEmptyStringSchema,
			idempotencyKey,
			"idempotencyKey",
		);
		const payload = parseOrThrow(
			EnqueueInputSchema as SafeParser<Record<string, unknown>>,
			input,
			"enqueue input",
		);
		const size = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
		if (size > this.#maxMessageBytes) {
			throw new CapnRequestError(
				`Message too large: ${size} bytes exceeds the ${this.#maxMessageBytes}-byte cap`,
			);
		}
		try {
			return await this.#core.call<EnqueueHomeMessageOutput>(
				"kernelRuntime/enqueueMessage",
				{
					...payload,
					conversationId: this.#conversationId,
					idempotencyKey: key,
				},
				{ timeoutMs: CAPN_CHAT_MUTATION_TIMEOUT_MS },
			);
		} catch (error) {
			throw enqueueRefusal(error) ?? error;
		}
	}

	async steer(
		input: Parameters<CapnConversationApi["steer"]>[0],
	): ReturnType<CapnConversationApi["steer"]> {
		this.#core.ensureLive();
		this.#core.takeToken();
		const payload = parseOrThrow(
			SteerHomeRunInputSchema,
			input,
			"steering input",
		);
		return this.#core.call("kernelRuntime/steerRun", payload);
	}

	async withdrawSteering(
		runId: string,
	): ReturnType<CapnConversationApi["withdrawSteering"]> {
		this.#core.ensureLive();
		this.#core.takeToken();
		return this.#core.call("kernelRuntime/controlRunSteering", {
			runId: parseOrThrow(NonEmptyStringSchema, runId, "runId"),
			action: "withdraw",
		});
	}

	/** Cancel an active run via `kernelRuntime/cancelRun` (single attempt). */
	async cancel(runId: string, reason?: string): Promise<CapnCancelOutput> {
		this.#core.ensureLive();
		this.#core.takeToken();
		const id = parseOrThrow(NonEmptyStringSchema, runId, "runId");
		const note = parseOrThrow(CancelReasonSchema, reason, "reason");
		return this.#core.call<CapnCancelOutput>(
			"kernelRuntime/cancelRun",
			{
				runId: id,
				...(note === undefined ? {} : { reason: note }),
			},
			{ timeoutMs: CAPN_CHAT_MUTATION_TIMEOUT_MS },
		);
	}

	/**
	 * Resolve what a run is waiting on via `kernelRuntime/respondApproval` —
	 * THE Home approval surface (single attempt).
	 */
	async respondApproval(params: CapnRespondApprovalParams): Promise<unknown> {
		this.#core.ensureLive();
		this.#core.takeToken();
		const payload = parseOrThrow(
			RespondApprovalParamsSchema as SafeParser<Record<string, unknown>>,
			params,
			"respondApproval params",
		);
		return this.#core.call<unknown>("kernelRuntime/respondApproval", payload);
	}

	// No [Symbol.dispose]: subscriptions are owned by the SESSION registry and
	// each SubscriptionCap disposes itself; dropping a conversation stub must
	// not kill a subscription the client still holds a live stub for. The
	// session root's disposer is the deterministic teardown for everything.
}
