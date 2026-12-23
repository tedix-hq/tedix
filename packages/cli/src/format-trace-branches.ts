import { isRecord } from "@tedix/api-contract/utils/is-record";

import { type InspectBundle, arrayValue } from "./format-payloads";
import { stringValue } from "./home-payload-string";
import type { HomeRunEvent } from "./home-run-events";

export function inspectTraceValue(
	value: unknown,
): Record<string, unknown> | null {
	if (!isRecord(value)) return null;
	return isRecord(value.trace) ? value.trace : value;
}

/**
 * Match a `--branch <id>` selector against one of a branch's identifying ids.
 * Exact match always wins; selectors of 4+ chars also match by prefix/suffix
 * in either direction, so both a copied id fragment and a longer/full child
 * branch id select the branch (branch rows may store a shortened form).
 */
function branchIdMatches(value: unknown, selector: string): boolean {
	if (typeof value !== "string" || value.length === 0) return false;
	if (value === selector) return true;
	if (Math.min(value.length, selector.length) < 4) return false;
	return (
		value.startsWith(selector) ||
		value.endsWith(selector) ||
		selector.startsWith(value) ||
		selector.endsWith(value)
	);
}

export function inspectTraceBranches(
	trace: Record<string, unknown>,
	branch?: string,
): Record<string, unknown>[] {
	const branches = Array.isArray(trace.branches)
		? trace.branches.filter(isRecord)
		: [];
	if (!branch) return branches;
	return branches.filter((item) =>
		[item.childRunId, item.delegatedTediId, item.workItemId].some((value) =>
			branchIdMatches(value, branch),
		),
	);
}

/**
 * Hydrate a branch's event ids to full event rows from the bundle's
 * childEvidence lane, when that lane covers this branch's child run (the
 * inspect bundle only fetches evidence for the run's direct delegation).
 * Returns null when hydration is unavailable so the caller can fall back to
 * the grouped id summary.
 */
export function branchEvidenceEvents(
	bundle: InspectBundle,
	childRunId: string | undefined,
): HomeRunEvent[] | null {
	if (!childRunId || !isRecord(bundle.childEvidence)) return null;
	const evidence = isRecord(bundle.childEvidence.evidence)
		? bundle.childEvidence.evidence
		: null;
	if (!evidence || stringValue(evidence.childRunId) !== childRunId) return null;
	const events = arrayValue(evidence.events);
	if (events.length === 0) return null;
	return events.map((event, index) => ({
		createdAt: stringValue(event.createdAt),
		id: stringValue(event.id),
		kind: stringValue(event.kind),
		offset: String(index),
		payload: event.payload,
	}));
}
