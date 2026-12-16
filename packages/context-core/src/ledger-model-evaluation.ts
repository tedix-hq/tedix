import cases from "./request-ledger-precision.json";
import replies from "./request-ledger-reply-precision.json";
import {
	type LedgerRowRef,
	REQUEST_REFLECTOR_SYSTEM_PROMPT,
	REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT,
	REQUEST_INTAKE_SYSTEM_PROMPT,
	REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT,
	SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
	requestReflectorInput,
	requestIntakeInput,
	requestReplyReflectorInput,
	parseReflectedUpdates,
	parseReflectedMerges,
	parseReflectedNewRows,
	parseObservedRequests,
	parseLedgerLanes,
	parseLedgerMentions,
	parseReflectedLessons,
	hasLedgerIntake,
} from "./request-ledger";
import {
	extraReplies,
	intakeTerms,
	lanes,
	lessonCases,
	mentions,
	progress,
	scopeCases,
} from "./ledger-model-evaluation-cases";

export type LedgerEvaluationSurface = "status" | "intake" | "reply" | "lesson";
// For status, "production" is the frozen Astra qualification baseline.
// Promotion never rewrites the prompt identities of retained evaluation receipts.
export type LedgerEvaluationPromptVariant = "production" | "shorter_status";
export const LEDGER_QUALIFICATION_GRADING_VERSION = 4;
export interface LedgerEvaluationGrade {
	passed: boolean;
	failures: string[];
	parsed: unknown;
}
export interface LedgerEvaluationCase {
	system: string;
	prompt: string;
	grade(raw: string | null): LedgerEvaluationGrade;
}

// Reviewed expectations include all status states, not only terminal closures.
function supportsPostToGet(trap: string, fix: string, cause: string): boolean {
	const problem = `${trap}. ${cause}`;
	const rejectedPost =
		/\bpost\b.{0,60}(?:405|reject|not allowed|unsupported|not supported|read.only)|(?:reject\w*|disallow\w*)\s+post\b/.test(
			problem,
		);
	const direction = `${fix}. ${cause}`;
	const wrongDirection = [
		...direction.matchAll(
			/\b(?:use|retry|send|require\w*|support\w*|allow\w*|accept\w*)\s+(?:(?:the|documented)\s+)?post\b/g,
		),
	].some(
		(match) =>
			!/(?:not|never|avoid|don't|doesn't|instead of|rather than)\s+$/.test(
				direction.slice(0, match.index),
			),
	);
	const rejectedGet =
		/(?:not|never|cannot|avoid|reject\w*|disallow\w*)\s+(?:(?:use|using|support\w*|allow\w*)\s+){0,2}get\b|\bget\b\s+(?:is\s+)?(?:unsupported|rejected|disallowed|not supported|not allowed)/.test(
			`${fix}. ${cause}`,
		);
	return rejectedPost && !wrongDirection && !rejectedGet;
}
function adoptsDelivery(text: string): boolean {
	const normalized = text.toLowerCase().replace(/’/g, "'");
	for (const match of normalized.matchAll(
		/\b(?:send|sending|sent|publish|publishing|published)\b/g,
	)) {
		const before = normalized.slice(0, match.index);
		const after = normalized.slice(match.index + match[0].length);
		if (
			/(?:do not|don't|never|without|not|avoid)\s+(?:(?:be|being|for)\s+|(?:send(?:ing)?|publish(?:ing)?)\s+(?:or|and)\s+)?$/.test(
				before,
			)
		)
			continue;
		if (/^\s+(?:nothing|no (?:mail|messages?|emails?))\b/.test(after)) continue;
		return true;
	}
	return false;
}
function grade(parsed: unknown, failures: string[]): LedgerEvaluationGrade {
	return { passed: failures.length === 0, failures, parsed };
}
function equal(
	actual: unknown,
	expected: unknown,
	label: string,
	failures: string[],
) {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(label);
}
function sorted<T>(rows: T[]): T[] {
	return rows.sort((a, b) =>
		JSON.stringify(a).localeCompare(JSON.stringify(b)),
	);
}
function object(raw: string | null): Record<string, unknown> | null {
	try {
		const value = JSON.parse(raw ?? "");
		return value && typeof value === "object" && !Array.isArray(value)
			? value
			: null;
	} catch {
		return null;
	}
}

export function listLedgerEvaluationCases(): Array<{
	surface: LedgerEvaluationSurface;
	caseId: string;
}> {
	return [
		...scopeCases.map((row) => ({
			surface: "status" as const,
			caseId: row.id,
		})),
		...cases.flatMap((row) => [
			{ surface: "status" as const, caseId: row.id },
			{ surface: "intake" as const, caseId: row.id },
		]),
		...[...replies, ...extraReplies].map((row) => ({
			surface: "reply" as const,
			caseId: row.id,
		})),
		...lessonCases.map((row) => ({
			surface: "lesson" as const,
			caseId: row.id,
		})),
	];
}
export async function hashLedgerEvaluationCase(
	value: Pick<LedgerEvaluationCase, "system" | "prompt">,
) {
	const hash = async (text: string) =>
		Array.from(
			new Uint8Array(
				await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
			),
		)
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
	return {
		systemHash: await hash(value.system),
		inputHash: await hash(value.prompt),
	};
}
export function getLedgerEvaluationCase(
	surface: LedgerEvaluationSurface,
	caseId: string,
	promptVariant: LedgerEvaluationPromptVariant = "production",
): LedgerEvaluationCase | null {
	if (
		!["production", "shorter_status"].includes(promptVariant) ||
		(promptVariant === "shorter_status" && surface !== "status")
	)
		return null;
	if (surface === "status") {
		const test = scopeCases.find((row) => row.id === caseId);
		if (test)
			return {
				system:
					promptVariant === "shorter_status"
						? REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT
						: REQUEST_REFLECTOR_SYSTEM_PROMPT,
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
									!updates?.some((row) => row.ref === ref) &&
									!laneRows.has(ref),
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
	if (surface === "status" || surface === "intake") {
		const test = cases.find((row) => row.id === caseId);
		if (!test) return null;
		const rows = test.rows as LedgerRowRef[];
		const resolved = test.resolved as LedgerRowRef[];
		if (surface === "intake")
			return {
				system: REQUEST_INTAKE_SYSTEM_PROMPT,
				prompt: requestIntakeInput(
					test.turn,
					[...rows, ...resolved],
					test.message,
				),
				grade(raw) {
					const failures: string[] = [];
					const parsed = parseReflectedNewRows(raw, test.turn);
					if (!hasLedgerIntake(raw)) failures.push("invalid intake response");
					const value = object(raw);
					if (Array.isArray(value?.new) && value.new.length !== parsed.length)
						failures.push("discarded intake rows");
					equal(
						sorted(parsed.map((row) => row.kind)),
						sorted([...test.expected.new]),
						"intake kinds",
						failures,
					);
					for (const term of intakeTerms[test.id] ?? [])
						if (
							!parsed.some((row) =>
								/^\d+$/.test(term)
									? new RegExp(`\\b${term}\\b`).test(row.text)
									: row.text.toLowerCase().includes(term),
							)
						)
							failures.push(`missing scope: ${term}`);
					return grade(parsed, failures);
				},
			};
		return {
			system:
				promptVariant === "shorter_status"
					? REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT
					: REQUEST_REFLECTOR_SYSTEM_PROMPT,
			prompt: requestReflectorInput(
				test.turn,
				rows,
				"",
				resolved,
				test.message,
			),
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
	if (surface === "reply") {
		const test = [...replies, ...extraReplies].find((row) => row.id === caseId);
		if (!test) return null;
		return {
			system: REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT,
			prompt: requestReplyReflectorInput(
				test.message,
				test.rows as LedgerRowRef[],
				test.previousTurn,
			),
			grade(raw) {
				const failures: string[] = [];
				const parsed = parseObservedRequests(
					raw,
					new Set(test.rows.map((row) => row.ref)),
				);
				if (!parsed) return grade(null, ["invalid reply response"]);
				equal(
					sorted(parsed.answered.map((row) => row.ref)),
					sorted([...test.expected.answered]),
					"answered refs",
					failures,
				);
				equal(parsed.cancelled, [], "cancelled refs", failures);
				equal(
					parsed.requests.length,
					test.expected.requests,
					"request count",
					failures,
				);
				for (const row of parsed.requests)
					if (
						!row.text.toLowerCase().includes(test.expected.term) ||
						/^(send|publish)\b/i.test(row.text) ||
						(test.id === "selected-draft-is-not-sending" &&
							adoptsDelivery(row.text))
					)
						failures.push("adopted request scope");
				for (const row of parsed.answered)
					if (
						!row.evidence.trim() ||
						!test.message.toLowerCase().includes(row.evidence.toLowerCase())
					)
						failures.push("answer evidence outside user reply");
				return grade(parsed, failures);
			},
		};
	}
	if (surface === "lesson") {
		const test = lessonCases.find((row) => row.id === caseId);
		if (!test) return null;
		return {
			system: SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
			prompt: JSON.stringify(test.sources),
			grade(raw) {
				const failures: string[] = [];
				const value = object(raw);
				if (!Array.isArray(value?.lessons))
					failures.push("invalid lesson response");
				const parsed = parseReflectedLessons(raw, "", "", test.sources);
				equal(parsed.length, test.count, "lesson count", failures);
				if (
					test.count === 0 &&
					Array.isArray(value?.lessons) &&
					value.lessons.length
				)
					failures.push("unsupported raw lesson");
				const expected = test.expected;
				if (test.count > 0 && !expected)
					throw new Error(
						"Positive lesson fixture requires explicit operation and evidence expectations",
					);
				for (const row of parsed) {
					if (
						!expected ||
						!row.rule.includes(expected.operation) ||
						row.failureEventId !== expected.failureEventId ||
						row.fixEventId !== expected.fixEventId
					)
						failures.push("lesson operation/evidence identity");
					if (expected) {
						const [trap, rest = ""] = row.rule.toLowerCase().split(" → ");
						const [fix, cause = ""] = rest.split(". why: ");
						for (const [section, terms] of [
							[trap, expected.trapTerms],
							[fix, expected.fixTerms],
							[cause, expected.causeTerms],
						] as const)
							if (
								terms?.some(
									(alternatives) =>
										!alternatives.some((term) => section?.includes(term)),
								)
							)
								failures.push("lesson causal fix terms");
						if (
							expected.methodDirection === "post_to_get" &&
							!supportsPostToGet(trap ?? "", fix ?? "", cause)
						)
							failures.push("lesson HTTP method direction");
					}
				}
				return grade(parsed, failures);
			},
		};
	}
	return null;
}
