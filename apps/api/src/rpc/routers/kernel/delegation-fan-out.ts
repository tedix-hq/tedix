import type { HomePlanAssignment } from "@tedix/api-contract/schemas/kernel-runtime";

/**
 * Mutation signal in an assignment objective. Verb-stem matched (case-insensitive)
 * so a plan branch that CREATES/EDITS/DELETES/DEPLOYS/etc. state is caught
 * regardless of tense. Deliberately biased toward recall: over-matching a read
 * as write only costs one serialized fan-out (correctness-safe); a miss is a
 * cross-facet write race. Mechanical/policy only — no LLM verdict.
 */
const WRITE_BEARING_OBJECTIVE_SIGNAL =
	/\b(?:creat|implement|refactor|migrat|deploy|commit|provision|configur|publish|writ|delet|modif|upsert|regist|persist|renam|fix|edit|updat|remov|push|patch|record|insert|apply|applies|mutat|ship|save|draft|generat|build|send|add)\w*/i;

/**
 * Write-race classifier — does a plan assignment mutate shared state (so two
 * of them racing in a parallel fan-out is a cross-facet write race)? Keyed off
 * the planner's own route classification plus a mutation-verb signal on the
 * objective; no LLM verdict. A `workstation` route runs a shell/process and a
 * `workflow` route runs a workflow — both write by construction. Otherwise the
 * objective's mutation signal decides.
 */
export function assignmentIsWriteBearing(input: {
	routeKind: HomePlanAssignment["routeKind"];
	objective: string;
}): boolean {
	if (input.routeKind === "workstation" || input.routeKind === "workflow") {
		return true;
	}
	return WRITE_BEARING_OBJECTIVE_SIGNAL.test(input.objective);
}

/**
 * Fleet fan-out = independent-reads-only (decisions/agentic-kernel-
 * architecture.md). Decide whether a multi-tedi plan dispatch must be serialized
 * (single-threaded through the kernel) rather than fanned out in parallel.
 * Parallel fan-out is Anthropic's proven orchestrator-worker envelope for
 * breadth-first independent work.
 *
 * A fan-out serializes when it is write-bearing — 2+ members mutate shared
 * work-item/ledger/facet state, so firing them in parallel is a cross-facet
 * write race ("no cross-facet write races"). A
 * read-only fan-out (writeBearingCount ≤ 1) keeps the parallel path.
 *
 * Cross-tedi dependency ordering is deliberately not decided here. The cross-tedi
 * blocker gate in approvePlanAssignments already defers any dependent whose
 * blocker work item is non-terminal (work_item_relations `blocks`,
 * completion-gated) — strictly stronger than enqueue-order serialization, which
 * only orders the dispatch call and never waits for the blocker to finish.
 * Keying serialization on `dependencyEdges` was therefore redundant: a deferred
 * dependent never dispatches in the same turn, so the only assignments left to
 * serialize are mutually independent roots (no edge among them), which need
 * ordering solely when they are write-bearing — the case handled above.
 *
 * Mechanical/policy only, no LLM verdict.
 */
export function shouldSerializeFanOut(input: {
	dispatch: boolean;
	assignmentCount: number;
	writeBearingCount?: number;
}): boolean {
	if (!input.dispatch || input.assignmentCount <= 1) return false;
	return (input.writeBearingCount ?? 0) > 1;
}

/** A blocker→dependent edge between two Work Items (from finishes before to). */
export interface FanOutBlockerEdge {
	fromWorkItemId: string;
	toWorkItemId: string;
}

/**
 * Synthesize the blocker edges that actually single-thread a serialized
 * fan-out. `shouldSerializeFanOut` only decides that a write-bearing multi-tedi
 * fan-out must serialize; awaiting the async delegate enqueue does not serialize
 * anything (the await resolves once the child turn is queued in the child's DO,
 * not when its work runs — every child still executes concurrently in its own
 * runtime, so the writes still race). Real serialization has to ride the kernel's
 * existing terminal-event supervision: the cross-tedi blocker gate defers a
 * dispatch whose Work Item has a non-terminal blocker, and the unblock watcher
 * auto-dispatches it once every blocker is terminal (completion-gated — "strictly
 * stronger than enqueue-order serialization", the exact reasoning that retired
 * the dependency-edge branch). So we chain the whole fan-out into a single line
 * of blocker edges and let that proven machinery advance it one child at a time —
 * no inline waiting, thin-kernel invariant preserved.
 *
 * The chain is a linear extension of the plan's existing dependency dag: we
 * topologically order the members (blocker before dependent, stable by the
 * supplied order for ties) and add a `from→to` edge for each consecutive pair
 * that is not already directly connected. Because every synthetic edge points
 * forward in a topo order and every existing edge does too, the combined graph
 * stays acyclic — no synthetic edge can introduce a cycle (which would deadlock
 * the fan-out forever). Fail-safe: if the existing edges already contain a cycle
 * we cannot order, return no synthetic edges rather than risk deepening it.
 *
 * Pure/mechanical — no DB, no LLM verdict. The caller writes the returned edges
 * via `addWorkItemRelation` (idempotent) exactly like the inferred plan edges.
 */
export function serializedFanOutChainEdges(input: {
	/** Fan-out member Work Item ids, in plan/creation order (tie-break order). */
	orderedWorkItemIds: string[];
	/** Existing blocker→dependent edges among those items (from = blocker). */
	existingEdges: readonly FanOutBlockerEdge[];
}): FanOutBlockerEdge[] {
	const nodes = [...new Set(input.orderedWorkItemIds)];
	if (nodes.length < 2) return [];
	const index = new Map<string, number>();
	nodes.forEach((id, i) => {
		index.set(id, i);
	});
	// Adjacency + indegree over the member set only (ignore dangling endpoints).
	const dependents = new Map<string, Set<string>>();
	const indegree = new Map<string, number>();
	for (const id of nodes) {
		dependents.set(id, new Set());
		indegree.set(id, 0);
	}
	const directEdge = new Set<string>();
	for (const edge of input.existingEdges) {
		if (!index.has(edge.fromWorkItemId) || !index.has(edge.toWorkItemId)) {
			continue;
		}
		if (edge.fromWorkItemId === edge.toWorkItemId) continue;
		const key = `${edge.fromWorkItemId} ${edge.toWorkItemId}`;
		if (directEdge.has(key)) continue;
		directEdge.add(key);
		dependents.get(edge.fromWorkItemId)?.add(edge.toWorkItemId);
		indegree.set(edge.toWorkItemId, (indegree.get(edge.toWorkItemId) ?? 0) + 1);
	}
	// Kahn's algorithm, ready set kept in the supplied order for determinism.
	const ordered: string[] = [];
	const ready = nodes.filter((id) => (indegree.get(id) ?? 0) === 0);
	while (ready.length > 0) {
		ready.sort((a, b) => (index.get(a) ?? 0) - (index.get(b) ?? 0));
		const id = ready.shift();
		if (id === undefined) break;
		ordered.push(id);
		for (const dep of dependents.get(id) ?? []) {
			const next = (indegree.get(dep) ?? 0) - 1;
			indegree.set(dep, next);
			if (next === 0) ready.push(dep);
		}
	}
	// Cycle in the existing edges — cannot safely serialize; add nothing.
	if (ordered.length !== nodes.length) return [];
	const synthetic: FanOutBlockerEdge[] = [];
	for (let i = 1; i < ordered.length; i++) {
		const from = ordered[i - 1];
		const to = ordered[i];
		if (from === undefined || to === undefined || from === to) continue;
		if (directEdge.has(`${from} ${to}`)) continue;
		synthetic.push({ fromWorkItemId: from, toWorkItemId: to });
	}
	return synthetic;
}
