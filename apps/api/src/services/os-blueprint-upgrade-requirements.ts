import type { OsBlueprintPreflight } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintRequirementChange } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import type {
	ExecutionPreflightPin,
	WorkItemExecutionPreflightDecision,
} from "@tedix/api-contract/schemas/work-execution";
import { canonicalJson } from "../lib/blueprint-digest";

type Decision = WorkItemExecutionPreflightDecision;

function decisionKey(decision: Pick<Decision, "kind" | "subject">): string {
	return `${decision.kind}\u0000${decision.subject}`;
}

function indexDecisions(decisions: Decision[]): Map<string, Decision> {
	const index = new Map<string, Decision>();
	for (const decision of decisions) {
		// First writer wins: a preflight emits one decision per declared subject,
		// and a duplicate would be a bug, not a second opinion to merge.
		if (!index.has(decisionKey(decision)))
			index.set(decisionKey(decision), decision);
	}
	return index;
}

function pinOf(pin: Decision["declaredPin"]): ExecutionPreflightPin | null {
	return pin ?? null;
}

function samePin(
	left: ExecutionPreflightPin | null,
	right: ExecutionPreflightPin | null,
): boolean {
	return canonicalJson(left) === canonicalJson(right);
}

/**
 * The raw declaration a decision is about, for kinds whose resolver emits no
 * `declaredPin`.
 *
 * Connection, layout and output decisions carry no pin — there is no version to
 * pin — so a pin-only diff concluded `unchanged` for every one of them. That
 * silently reported "0 requirements changed" for a connection whose scopes
 * broadened, an output repointed at a different gadget and kind, and a whole
 * layout rewrite. The decision record persisted from that report does not keep
 * the raw blobs, so the understatement was unrecoverable after the fact.
 */
function declarationFor(
	requirements: OsBlueprintPreflight["requirements"],
	decision: Pick<Decision, "kind" | "subject">,
): unknown {
	if (!requirements) return null;
	switch (decision.kind) {
		case "connection":
			return (
				requirements.connections.find(
					(entry) => entry.providerId === decision.subject,
				) ?? null
			);
		case "layout":
			return requirements.layout ?? null;
		case "output":
			return (
				requirements.outputs.find(
					(entry) => entry.title === decision.subject,
				) ?? null
			);
		default:
			// skill / policy_pack / model carry a declaredPin, which is the
			// stronger comparison — the pin IS the identity there.
			return null;
	}
}

export function diffRequirements(input: {
	pinnedNow: OsBlueprintPreflight;
	candidateNow: OsBlueprintPreflight;
	atInstantiation: OsBlueprintPreflight | null;
}): OsBlueprintRequirementChange[] {
	const pinnedIndex = indexDecisions(input.pinnedNow.decisions);
	const candidateIndex = indexDecisions(input.candidateNow.decisions);
	const storedIndex = indexDecisions(input.atInstantiation?.decisions ?? []);
	const changes: OsBlueprintRequirementChange[] = [];
	const seen = new Set<string>();
	for (const decision of [
		...input.pinnedNow.decisions,
		...input.candidateNow.decisions,
	]) {
		const key = decisionKey(decision);
		if (seen.has(key)) continue;
		seen.add(key);
		const pinned = pinnedIndex.get(key) ?? null;
		const candidate = candidateIndex.get(key) ?? null;
		const stored = storedIndex.get(key) ?? null;
		const pinnedDeclaredPin = pinned ? pinOf(pinned.declaredPin) : null;
		const candidateDeclaredPin = candidate
			? pinOf(candidate.declaredPin)
			: null;
		// When neither side carries a pin, fall back to the DECLARATION itself.
		// Concluding "unchanged" from two absent pins is what let a scope
		// broadening read as no change at all.
		const pinsComparable =
			pinnedDeclaredPin !== null || candidateDeclaredPin !== null;
		const declarationsMatch = pinsComparable
			? samePin(pinnedDeclaredPin, candidateDeclaredPin)
			: canonicalJson(
					declarationFor(input.pinnedNow.requirements, decision),
				) ===
				canonicalJson(
					declarationFor(input.candidateNow.requirements, decision),
				);
		const change: OsBlueprintRequirementChange["change"] = !pinned
			? "added"
			: !candidate
				? "removed"
				: declarationsMatch
					? "unchanged"
					: "repinned";
		// The row reports the decision it is about: the candidate's when the
		// candidate declares the subject, otherwise the pinned revision's. Both
		// are real reads; neither is synthesized.
		const reported = candidate ?? pinned;
		if (!reported) continue;
		changes.push({
			kind: decision.kind,
			subject: decision.subject,
			change,
			verdictAtInstantiation: stored?.verdict ?? null,
			pinnedVerdict: pinned?.verdict ?? null,
			candidateVerdict: candidate?.verdict ?? null,
			driftedSinceInstantiation: Boolean(
				stored && pinned && stored.verdict !== pinned.verdict,
			),
			pinnedDeclaredPin,
			candidateDeclaredPin,
			candidateResolvedPin: candidate ? pinOf(candidate.resolvedPin) : null,
			reason: reported.reason,
		});
	}
	return changes;
}
