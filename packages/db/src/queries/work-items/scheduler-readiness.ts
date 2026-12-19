import type { WorkItem } from "../../schema/work-items";

export interface ReadyWorkScoreFactors {
	priority: number;
	urgency: number;
	aging: number;
	downstream: number;
	criticalPath: number;
	risk: number;
	cost: number;
	verifierBackpressure: number;
}

export interface ReadyWorkCandidate {
	workItem: WorkItem;
	score: number;
	factors: ReadyWorkScoreFactors;
	readiness: { state: "ready"; reasons: [] };
	graphTruncated: boolean;
	resourceClaims: WorkExecutionResourceClaim[];
}

export interface WorkExecutionResourceClaim {
	poolId: string;
	resourceKey: string;
	allocationMode: "exclusive" | "capacity";
	quantity: number;
	capacity: number;
	reserved: number;
}

const priorityScore = { urgent: 100, high: 70, normal: 40, low: 10 } as const;
const riskPenalty = { low: 0, medium: 5, high: 15, critical: 30 } as const;
const DAY_MS = 86_400_000;
/** Urgency ceiling, reached exactly when a live deadline lands on `now`. */
const URGENCY_PEAK = 50;
/** Residual urgency a long-lapsed deadline keeps forever. */
const URGENCY_LAPSED_FLOOR = 5;
/** Days over which the lapsed-deadline surplus above the floor halves. */
const URGENCY_LAPSED_HALF_LIFE_DAYS = 14;
/** Aging-fairness ceiling; reached after 210 days of waiting. */
const AGING_CEILING = 30;

/** Legacy values such as `immediately` carry no schedulable date. */
function parseSchedulerInstant(
	value: string | null | undefined,
): number | null {
	if (!value) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

/** First parseable of the hard deadline then the preferred due date. */
function resolveSchedulerDueAt(
	item: Pick<WorkItem, "deadline" | "dueDate">,
): number | null {
	return (
		parseSchedulerInstant(item.deadline) ?? parseSchedulerInstant(item.dueDate)
	);
}

/**
 * Urgency rises over the last 25 days before a deadline. After it passes,
 * urgency decays toward the floor so stale deadlines don't outrank live work.
 */
function computeUrgencyScore(dueAtMs: number | null, nowMs: number): number {
	if (dueAtMs === null || !Number.isFinite(nowMs)) return 0;
	const daysUntilDue = (dueAtMs - nowMs) / DAY_MS;
	if (daysUntilDue >= 0) return Math.max(0, URGENCY_PEAK - daysUntilDue * 2);
	return (
		URGENCY_LAPSED_FLOOR +
		(URGENCY_PEAK - URGENCY_LAPSED_FLOOR) *
			2 ** (daysUntilDue / URGENCY_LAPSED_HALF_LIFE_DAYS)
	);
}

/** Bounded anti-starvation credit for how long work has waited. */
function computeAgingScore(createdAtMs: number | null, nowMs: number): number {
	if (createdAtMs === null || !Number.isFinite(nowMs)) return 0;
	return Math.min(
		AGING_CEILING,
		Math.max(0, (nowMs - createdAtMs) / DAY_MS) / 7,
	);
}

export function createReadyWorkScorer(
	graphEdges: readonly { from: string; to: string }[],
	edgeLimit: number,
	candidateLimit: number,
	now: string,
) {
	const edgeTruncated = graphEdges.length > edgeLimit;
	const edges = graphEdges.slice(0, edgeLimit);
	const walkLimit = Math.max(candidateLimit * 2, 1);
	const nowMs = Date.parse(now);

	function downstream(root: string) {
		const seen = new Set<string>();
		const queue = [root];
		while (queue.length && seen.size < walkLimit) {
			const n = queue.shift()!;
			for (const e of edges)
				if (e.from === n && !seen.has(e.to)) {
					seen.add(e.to);
					queue.push(e.to);
				}
		}
		return { count: seen.size, truncated: queue.length > 0 };
	}

	function criticalPath(root: string) {
		let length = 0;
		const queue: [string, number, Set<string>][] = [[root, 0, new Set([root])]];
		let visited = 0;
		while (queue.length && visited < walkLimit) {
			const [n, d, path] = queue.shift()!;
			visited++;
			length = Math.max(length, d);
			for (const e of edges)
				if (e.from === n && !path.has(e.to)) {
					const next = new Set(path);
					next.add(e.to);
					queue.push([e.to, d + 1, next]);
				}
		}
		return { length, truncated: queue.length > 0 };
	}

	function scoreReadyWork(
		item: WorkItem,
		actualCostMicros: number,
		pendingEvidenceCount: number,
	) {
		const down = downstream(item.id);
		const critical = criticalPath(item.id);
		const factors: ReadyWorkScoreFactors = {
			priority: priorityScore[item.priority],
			urgency: computeUrgencyScore(resolveSchedulerDueAt(item), nowMs),
			aging: computeAgingScore(parseSchedulerInstant(item.createdAt), nowMs),
			downstream: Math.min(50, down.count * 2),
			criticalPath: Math.min(40, critical.length * 5),
			risk: -riskPenalty[item.riskLevel],
			cost: -Math.min(30, actualCostMicros / 1_000_000),
			verifierBackpressure: -Math.min(40, pendingEvidenceCount * 10),
		};
		const summed = Object.values(factors).reduce((a, b) => a + b, 0);
		return {
			score: Number.isFinite(summed) ? summed : 0,
			factors,
			graphTruncated: edgeTruncated || down.truncated || critical.truncated,
		};
	}

	return { edgeTruncated, scoreReadyWork };
}

export function compareReadyWork(a: ReadyWorkCandidate, b: ReadyWorkCandidate) {
	return (
		priorityScore[b.workItem.priority] - priorityScore[a.workItem.priority] ||
		b.score - a.score ||
		a.workItem.id.localeCompare(b.workItem.id)
	);
}
