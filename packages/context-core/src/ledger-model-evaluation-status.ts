import { type ScopeCase, scopeCases } from "./ledger-model-evaluation-cases";
import {
	equal,
	grade,
	object,
	sorted,
} from "./ledger-model-evaluation-grading";
import {
	lanes,
	mentions,
	progress,
} from "./ledger-model-evaluation-precision-expectations";
import type {
	LedgerEvaluationCase,
	LedgerEvaluationPromptVariant,
} from "./ledger-model-evaluation-types";
import {
	type LedgerRowRef,
	REQUEST_REFLECTOR_SYSTEM_PROMPT,
	REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT,
	parseLedgerLanes,
	parseLedgerMentions,
	parseReflectedMerges,
	parseReflectedUpdates,
	requestReflectorInput,
} from "./request-ledger";
import cases from "./request-ledger-precision.json";

function scopeEvaluationCase(
	test: ScopeCase,
	system: string,
): LedgerEvaluationCase {
	return {
		system,
		prompt: requestReflectorInput(
			test.turn,
			test.rows,
			test.activity,
			[],
			test.message,
			test.scopes,
		),
		grade(raw) {
			const failures: string[] = [];
			const value = object(raw);
			const refs = new Set(test.rows.map((row) => row.ref));
			const source = `${test.message}\n${test.turn}\n${test.activity}`;
			const updates = parseReflectedUpdates(raw, refs, source);
			const laneRows = parseLedgerLanes(raw, refs, source);
			const mentioned = parseLedgerMentions(raw, refs, source);
			if (!value || !updates) failures.push("invalid status response");
			equal(
				sorted((updates ?? []).map((row) => [row.ref, row.status])),
				sorted([...test.updates]),
				"original-scope statuses",
				failures,
			);
			equal(
				sorted([...laneRows].map(([ref, row]) => [ref, row.running])),
				sorted([...test.lanes]),
				"original-scope lanes",
				failures,
			);
			equal(
				[...mentioned.keys()]
					.filter(
						(ref) =>
							!updates?.some((row) => row.ref === ref) && !laneRows.has(ref),
					)
					.sort(),
				[...test.mentions].sort(),
				"original-scope mentions",
				failures,
			);
			if (
				Array.isArray(value?.updates) &&
				value.updates.length !== updates?.length
			)
				failures.push("discarded status updates");
			if (!Array.isArray(value?.merges) || value.merges.length)
				failures.push("unexpected scope merge");
			return grade(
				{ updates, lanes: [...laneRows], mentions: [...mentioned] },
				failures,
			);
		},
	};
}

export function getStatusEvaluationCase(
	caseId: string,
	promptVariant: LedgerEvaluationPromptVariant,
): LedgerEvaluationCase | null {
	const system =
		promptVariant === "shorter_status"
			? REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT
			: REQUEST_REFLECTOR_SYSTEM_PROMPT;
	const scopeCase = scopeCases.find((row) => row.id === caseId);
	if (scopeCase) return scopeEvaluationCase(scopeCase, system);

	const test = cases.find((row) => row.id === caseId);
	if (!test) return null;
	const rows = test.rows as LedgerRowRef[];
	const resolved = test.resolved as LedgerRowRef[];
	return {
		system,
		prompt: requestReflectorInput(test.turn, rows, "", resolved, test.message),
		grade(raw) {
			const failures: string[] = [];
			const source = `${test.message}\n${test.turn}`;
			const refs = new Set(rows.map((row) => row.ref));
			const updates = parseReflectedUpdates(raw, refs, source);
			const value = object(raw);
			if (!value || !updates) failures.push("invalid status response");
			if (
				Array.isArray(value?.updates) &&
				value.updates.length !== updates?.length
			)
				failures.push("discarded status updates");
			if (
				value?.mentioned &&
				typeof value.mentioned === "object" &&
				Object.keys(value.mentioned).some((ref) => !refs.has(ref))
			)
				failures.push("unknown mentioned ref");
			// Reviewed expectations include all status states, not only terminal closures.
			const expected: Array<[string, string]> = [
				...test.expected.done.map((ref) => [ref, "done"] as [string, string]),
				...test.expected.cancelled.map(
					(ref) => [ref, "cancelled"] as [string, string],
				),
			];
			if (progress.has(test.id)) expected.push(["r1", "in_progress"]);
			if (test.id === "acted-thread-rule")
				expected.push(["r1", "waiting_on_user"]);
			const actualUpdates = sorted(
				(updates ?? []).map((row) => [row.ref, row.status]),
			);
			// These historical inputs do not uniquely establish an intermediate status.
			// Explicit held-out cases separately pin started work and a missing human verdict.
			const allowedUpdates =
				test.id === "missing-tool-error" ||
				test.id === "do-not-close-live-with-local"
					? [[], [["r1", "in_progress"]]]
					: test.id === "acted-thread-rule"
						? [[], [["r1", "waiting_on_user"]]]
						: [sorted(expected)];
			if (
				!allowedUpdates.some(
					(allowed) =>
						JSON.stringify(allowed) === JSON.stringify(actualUpdates),
				)
			)
				failures.push("all status updates");
			equal(
				sorted(
					parseReflectedMerges(raw, [...rows, ...resolved]).map((row) => [
						row.ref,
						row.into,
					]),
				),
				sorted([...test.expected.merges]),
				"merge roots",
				failures,
			);
			equal(
				[...parseLedgerLanes(raw, refs, source)].map(([ref, row]) => [
					ref,
					row.running,
				]),
				lanes.has(test.id) ? [["r1", true]] : [],
				"lane state",
				failures,
			);
			equal(
				[...parseLedgerMentions(raw, refs, source).keys()]
					.filter(
						(ref) =>
							!updates?.some((row) => row.ref === ref) &&
							!parseLedgerLanes(raw, refs, source).has(ref),
					)
					.sort(),
				mentions.has(test.id) ||
					(["acted-thread-rule", "do-not-close-live-with-local"].includes(
						test.id,
					) &&
						updates?.length === 0)
					? ["r1"]
					: [],
				"mentioned refs",
				failures,
			);
			if (
				test.id === "acted-thread-rule" &&
				updates?.length &&
				parseLedgerMentions(raw, refs, source).has("r1")
			)
				failures.push("redundant acted-thread mention");
			if (test.id === "do-not-close-live-with-local") {
				if (!Array.isArray(value?.lanes) || value.lanes.length)
					failures.push("unexpected Cloud lane");
				if (!Array.isArray(value?.merges) || value.merges.length)
					failures.push("unexpected Cloud merge");
				if (
					updates?.length &&
					value?.mentioned &&
					typeof value.mentioned === "object" &&
					Object.keys(value.mentioned).length
				)
					failures.push("redundant Cloud mention");
			}
			for (const field of ["updates", "lanes", "merges"])
				if (
					Array.isArray(value?.[field]) &&
					(value[field] as Array<{ ref?: string }>).some(
						(row) => !refs.has(row.ref ?? ""),
					)
				)
					failures.push(`unknown ${field} ref`);
			return grade(
				{
					updates,
					lanes: [...parseLedgerLanes(raw, refs, source)],
					mentions: [...parseLedgerMentions(raw, refs, source)],
				},
				failures,
			);
		},
	};
}
