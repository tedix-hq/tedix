/** Safety bound for durable root turns, including context assembly and settlement. */
export const MAX_ACTIVE_DURABLE_TURNS = 2;

export function turnRetryDelaySeconds(runId: string): number {
	let hash = 2166136261;
	for (let i = 0; i < runId.length; i++)
		hash = Math.imul(hash ^ runId.charCodeAt(i), 16777619);
	return 15 + ((hash >>> 0) % 16);
}

export interface DeferredFacetTurn {
	text: "";
	stopReason: "turn_deferred";
	toolCalls: [];
	retryAfterSeconds: number;
}

/**
 * Extra slot only a turn someone is directly waiting on may take, so its wait
 * never depends on how many scheduled or delegated turns are running.
 */
export const DIRECT_PERSON_OVERFLOW_TURNS = 1;

/** A waiting person's turn asks again this often. */
export const PERSON_TURN_RETRY_SECONDS = 10;
/** A person's turn that stopped asking no longer holds a slot back. */
const PERSON_WAIT_FRESH_MS = 45_000;

/** A memory run waits for a quiet moment at most this long, so it is not lost. */
export const MEMORY_TURN_PATIENCE_MS = 5 * 60_000;

/** Never queue a promise in the DO: the caller must release its Workflow step. */
export class FacetTurnAdmission {
	private readonly active = new Set<string>();
	/** Admitted turns no person is waiting on. */
	private readonly background = new Set<string>();
	/** Admitted memory runs. */
	private readonly memory = new Set<string>();
	/** When each waiting memory run first asked. */
	private readonly memoryAskedAt = new Map<string, number>();
	/** Deferred turns a signed-in person started, by the time they last asked. */
	private readonly waitingPeople = new Map<string, number>();

	constructor(
		private readonly limit = MAX_ACTIVE_DURABLE_TURNS,
		private readonly now: () => number = Date.now,
		private readonly directOverflow = DIRECT_PERSON_OVERFLOW_TURNS,
	) {
		if (!Number.isSafeInteger(limit) || limit < 1)
			throw new Error("Invalid active turn limit");
	}

	get activeCount(): number {
		return this.active.size;
	}

	/**
	 * `person` marks a turn a signed-in person started from the chat. While one
	 * waits, a freed slot is kept for it: scheduled and other background turns
	 * stay deferred until it has been admitted or has stopped asking.
	 *
	 * `direct` marks the narrower case of a member's own request, or a session
	 * acting for one: it may also use the overflow slot, so it starts even when
	 * every ordinary slot holds a long scheduled or delegated turn. `direct`
	 * implies `person`.
	 *
	 * With more than one slot, background turns never fill them all: one is
	 * left for a person, so a long scheduled turn cannot keep someone waiting
	 * until it ends.
	 *
	 * `memory` marks a tedi looking back on finished work. It steps aside: it
	 * starts when no other turn runs or waits, and holds no slot against the
	 * others, which then share the overflow slot with it. After
	 * {@link MEMORY_TURN_PATIENCE_MS} on a busy tedi it takes a free slot.
	 */
	async run<T>(
		runId: string,
		turn: () => Promise<T>,
		options: { person?: boolean; direct?: boolean; memory?: boolean } = {},
	): Promise<T | DeferredFacetTurn> {
		const direct = options.direct === true;
		const person = direct || options.person === true;
		const memory = !person && options.memory === true;
		const others = this.active.size - this.memory.size;
		if (
			this.active.has(runId) ||
			this.active.size >= this.limit + this.directOverflow ||
			(memory
				? this.memoryMustWait(runId, others)
				: others >= this.limit + (direct ? this.directOverflow : 0) ||
					(!person &&
						(this.personWaiting() ||
							this.background.size >= Math.max(1, this.limit - 1))))
		) {
			if (person && !this.active.has(runId))
				this.waitingPeople.set(runId, this.now());
			return {
				text: "",
				stopReason: "turn_deferred",
				toolCalls: [],
				retryAfterSeconds: person
					? PERSON_TURN_RETRY_SECONDS
					: turnRetryDelaySeconds(runId),
			};
		}
		// Claim synchronously before context, tool or facet allocation. Work lease
		// renewal is outside this gate so queued delegated turns retain authority.
		this.active.add(runId);
		if (memory) this.memory.add(runId);
		else if (!person) this.background.add(runId);
		this.memoryAskedAt.delete(runId);
		this.waitingPeople.delete(runId);
		try {
			return await turn();
		} finally {
			this.active.delete(runId);
			this.background.delete(runId);
			this.memory.delete(runId);
		}
	}

	private memoryMustWait(runId: string, others: number): boolean {
		const askedAt = this.memoryAskedAt.get(runId) ?? this.now();
		this.memoryAskedAt.set(runId, askedAt);
		if (this.memory.size > 0 || this.personWaiting()) return true;
		const patient = this.now() - askedAt < MEMORY_TURN_PATIENCE_MS;
		return others >= (patient ? 1 : this.limit);
	}

	private personWaiting(): boolean {
		const staleBefore = this.now() - PERSON_WAIT_FRESH_MS;
		for (const [runId, askedAt] of this.waitingPeople)
			if (askedAt < staleBefore) this.waitingPeople.delete(runId);
		return this.waitingPeople.size > 0;
	}
}
