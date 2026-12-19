import { MAX_ACTIVE_DURABLE_TURNS } from "./facet-turn-admission";

/** The Agents SDK's root-to-facet lifecycle drive (`cf:facet-wake`). */
const FACET_WAKE = "cf:facet-wake";
/**
 * A drive whose next wake is this close is a Pi heartbeat: the facet still has
 * a turn running in this isolate. Pi's heartbeat is 30 seconds.
 */
export const FACET_WAKE_RUNNING_MS = 45_000;

type LifecycleTarget = { key: string; data: string };
type LifecycleEnvelope = { capability?: string; payload?: unknown };
type RouteToTarget = (
	target: LifecycleTarget,
	envelope: LifecycleEnvelope,
) => Promise<unknown>;

/**
 * Bounds how many conversation facets the root's alarm wakes at once.
 *
 * Facets share the root's isolate memory. Waking a facet opens Pi, which
 * resumes every unfinished task it holds, outside `FacetTurnAdmission`. After
 * a memory-limit reset, a large tedi has several facets with unfinished
 * turns, and the SDK drives the next one after a five-second budget, so all of
 * them resumed together and exhausted the isolate again (Work fab0886a).
 * A facet already running here keeps its own wakes; a new facet waits while
 * running facets and admitted turns fill the turn limit. A `busy` reply makes
 * the SDK try again in 30 seconds without counting a failure.
 */
export class FacetWakeGate {
	private readonly driving = new Set<string>();
	private readonly running = new Map<string, number>();

	constructor(
		private readonly activeTurns: () => number,
		private readonly limit = MAX_ACTIVE_DURABLE_TURNS,
		private readonly now: () => number = Date.now,
	) {}

	async route(
		target: LifecycleTarget,
		envelope: LifecycleEnvelope,
		forward: RouteToTarget,
	): Promise<unknown> {
		const drive =
			envelope.capability === FACET_WAKE &&
			(envelope.payload as { type?: unknown } | undefined)?.type === "drive";
		if (!drive) return forward(target, envelope);
		const { key } = target;
		const now = this.now();
		for (const [other, until] of this.running)
			if (until <= now) this.running.delete(other);
		if (!this.driving.has(key) && !this.running.has(key)) {
			const awake = new Set([...this.driving, ...this.running.keys()]).size;
			if (awake + this.activeTurns() >= this.limit) return { busy: true };
		}
		this.driving.add(key);
		try {
			const reply = await forward(target, envelope);
			const next = (reply as { next?: unknown } | null)?.next;
			if (
				typeof next === "number" &&
				next - this.now() <= FACET_WAKE_RUNNING_MS
			)
				this.running.set(key, this.now() + FACET_WAKE_RUNNING_MS);
			else this.running.delete(key);
			return reply;
		} catch (error) {
			this.running.delete(key);
			throw error;
		} finally {
			this.driving.delete(key);
		}
	}

	/** Route the root's facet drives through this gate. */
	install(agent: object): void {
		const host = agent as { _routeLifecycleToTarget: RouteToTarget };
		const forward = host._routeLifecycleToTarget.bind(agent);
		host._routeLifecycleToTarget = (target, envelope) =>
			this.route(target, envelope, forward);
	}
}
