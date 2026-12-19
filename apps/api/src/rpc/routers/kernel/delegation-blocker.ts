/** Stop reason id for a child that declared it could not proceed. */
export const BLOCKED_STOP_REASON = "blocked";

export const DELEGATION_BLOCKER_KINDS = [
	"missing_repository",
	"missing_access",
	"missing_capability",
	"transient",
] as const;
export type DelegationBlockerKind = (typeof DELEGATION_BLOCKER_KINDS)[number];

/**
 * What stopped a delegated child before it could do the work, as data Home can
 * act on: re-route to a tedi that has the capability, retry once after a
 * transient failure, or ask the person for the one thing to connect or allow.
 * `detail` is the child's plain-words description of what is missing.
 */
export type DelegationBlocker = {
	kind: DelegationBlockerKind;
	detail: string;
	/** `declared` when the child wrote the `Blocked (<kind>):` line; `inferred` when its text plainly carries a known blocker. */
	source: "declared" | "inferred";
};

// The child's protocol line: `Blocked (missing_repository): no repository is connected yet.`
// Only the first non-empty line declares a blocker; mentions further down do not.
const BLOCKED_LINE_RE =
	/^[\s#*>`_-]*Blocked\s*\((missing_repository|missing_access|missing_capability|transient)\)\s*:\s*(.+?)\s*$/i;
// Text that says, in the runtime's or the model's own words, that nothing was
// done because a known dependency is missing. Checked against the report's
// head only, so a long answer that merely mentions a configuration does not
// turn into a blocker.
const NO_PROGRESS_RE =
	/\b(?:accomplished nothing|nothing (?:was )?(?:accomplished|done|produced)|could not (?:start|proceed|begin|continue)|did not (?:get|make) (?:any )?progress|unable to (?:start|proceed|continue))\b/i;
const INFERRED_BLOCKERS: ReadonlyArray<{
	kind: DelegationBlockerKind;
	match: RegExp;
	detail: string;
	/** Strong enough on its own; no no-progress phrase needed. */
	standalone?: boolean;
}> = [
	{
		kind: "missing_repository",
		match:
			/repository_not_configured|No repository is (?:configured|connected)/i,
		detail: "no repository is connected for this worker yet.",
		standalone: true,
	},
	{
		kind: "missing_capability",
		match:
			/\bcapability (?:gap|tool unavailable)\b|\bno (?:tool|app) (?:is )?(?:available|connected) (?:for|to)\b/i,
		detail: "a tool this task needs is not connected for this worker.",
	},
	{
		kind: "missing_access",
		match:
			/\b(?:unavailable or unauthorized|not authorized|unauthori[sz]ed|permission denied|access (?:is )?denied|403 Forbidden|missing (?:scope|permission)s?)\b/i,
		detail: "this worker is not allowed to use something the task needs.",
	},
];
const INFERRED_HEAD_CHARS = 600;
const BLOCKER_DETAIL_CHARS = 240;

function clampBlockerDetail(detail: string): string {
	const oneLine = detail.replace(/\s+/g, " ").trim();
	return oneLine.length > BLOCKER_DETAIL_CHARS
		? `${oneLine.slice(0, BLOCKER_DETAIL_CHARS - 1).trimEnd()}…`
		: oneLine;
}

/**
 * The blocker the child declared on its first line, or the one its text
 * plainly carries. `null` for an ordinary answer. Call with marker-free text.
 */
export function parseDelegationBlocker(
	text: string | null | undefined,
): DelegationBlocker | null {
	if (!text) return null;
	const firstLine = text
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	const declared = firstLine ? BLOCKED_LINE_RE.exec(firstLine) : null;
	if (declared?.[1] && declared[2]) {
		return {
			kind: declared[1].toLowerCase() as DelegationBlockerKind,
			detail: clampBlockerDetail(declared[2]),
			source: "declared",
		};
	}
	const head = text.slice(0, INFERRED_HEAD_CHARS);
	const noProgress = NO_PROGRESS_RE.test(head);
	for (const candidate of INFERRED_BLOCKERS) {
		if (!candidate.match.test(head)) continue;
		if (!candidate.standalone && !noProgress) continue;
		return {
			kind: candidate.kind,
			detail: candidate.detail,
			source: "inferred",
		};
	}
	return null;
}

/** Read a persisted blocker record back; any other shape is `null`. */
export function delegationBlockerFromRecord(
	value: unknown,
): DelegationBlocker | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const kind = record.kind;
	const detail = typeof record.detail === "string" ? record.detail.trim() : "";
	if (
		typeof kind !== "string" ||
		!(DELEGATION_BLOCKER_KINDS as readonly string[]).includes(kind) ||
		!detail
	)
		return null;
	return {
		kind: kind as DelegationBlockerKind,
		detail,
		source: record.source === "inferred" ? "inferred" : "declared",
	};
}
