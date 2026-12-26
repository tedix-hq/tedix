import * as z from "zod";
import { MAX_LANE_FINAL_MESSAGE } from "@tedix/api-contract/schemas/work-agent-sessions";
import {
	evidenceRefsSchema,
	laneResultDeclarationSchema,
	type LaneResultDeclaration,
} from "./lane-result-schema";
import {
	codexResultKeys,
	codexResultVariants,
	dropNestedNulls,
	normalizeCheckVersion,
	normalizeResultField,
} from "./lane-result-normalize";

export type AdmittedFence = Pick<
	LaneResultDeclaration,
	"workItemId" | "workVersion" | "outcomeText"
>;

/** Fields that hold plain text only; ids, outcomes and evidence stay strict. */
const PLAIN_TEXT_FIELDS = new Set([
	"note",
	"summary",
	"remaining",
	"unverified",
	"reason",
	"missing",
	"rootCause",
]);

/** Agents sometimes send several points as a list where one text is wanted. */
const joinPlainText = (key: string, field: unknown) =>
	PLAIN_TEXT_FIELDS.has(key) &&
	Array.isArray(field) &&
	field.length > 0 &&
	field.every((entry) => typeof entry === "string")
		? field.join("\n")
		: field;

function parseResult(
	value: unknown,
	flat: boolean,
	warn: (message: string) => void,
	admitted?: AdmittedFence,
): LaneResultDeclaration {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return laneResultDeclarationSchema.parse(value);
	let record: object = value;
	if (admitted) {
		// The runner already knows the admitted fence; a reply that leaves it
		// out is an echo slip, not a different Work.
		const omitted = (
			["workItemId", "workVersion", "outcomeText"] as const
		).filter((key) => (record as Record<string, unknown>)[key] === undefined);
		if (omitted.length) {
			const filled = Object.fromEntries(
				omitted.map((key) => [key, admitted[key]]),
			);
			record = { ...record, ...filled };
			warn(
				`TEDIX_LANE_RESULT omitted ${omitted.join(", ")}; filled from the admitted Work`,
			);
		}
	}
	const outcome = (record as { outcome?: unknown }).outcome;
	const variant = codexResultVariants.find(
		(variant) =>
			(variant.properties!.outcome as { const?: unknown }).const === outcome,
	);
	const own = variant?.properties;
	if (!own) return laneResultDeclarationSchema.parse(record);
	if (outcome === "review_verdict") {
		const { verdict, coversVersion } = record as Record<string, unknown>;
		record = {
			...record,
			verdict:
				typeof verdict === "string" ? verdict.trim().toLowerCase() : verdict,
			coversVersion: normalizeCheckVersion(coversVersion),
		};
	} else {
		const { evidence, evidenceRefs, ...rest } = record as Record<
			string,
			unknown
		>;
		if (evidence != null) {
			// Outside a review, agents sometimes send links under the older name.
			const alias = evidenceRefsSchema.safeParse(
				typeof evidence === "string" ? [evidence] : evidence,
			);
			if (alias.success)
				record = { ...rest, evidenceRefs: evidenceRefs ?? alias.data };
		}
	}
	const { taskOutput } = record as Record<string, unknown>;
	if (typeof taskOutput === "string") {
		try {
			record = { ...record, taskOutput: JSON.parse(taskOutput) };
		} catch {
			// The schema refuses text that is not JSON and names the field.
		}
	}
	const ignored: string[] = [];
	const fields = Object.entries(record)
		.filter(([key, field]) => {
			if (flat && field === null && codexResultKeys.includes(key)) return false;
			// A field that does not apply may be written as null, as the brief allows.
			if (field === null && !variant.required?.includes(key)) return false;
			// A non-null field for another outcome must fail the strict schema.
			if (codexResultKeys.includes(key)) return true;
			ignored.push(key);
			return false;
		})
		.map(([key, field]) => [
			key,
			normalizeResultField(
				joinPlainText(key, flat ? dropNestedNulls(field) : field),
				own[key],
				key,
				ignored,
			),
		]);
	const result = laneResultDeclarationSchema.parse(Object.fromEntries(fields));
	if (ignored.length)
		warn(
			`Ignored unsupported TEDIX_LANE_RESULT fields ${JSON.stringify(ignored).slice(0, 400)}`,
		);
	return result;
}

export function parseCodexLaneResult(
	message: string,
	warn = console.warn,
): LaneResultDeclaration {
	return parseResult(JSON.parse(message), true, warn);
}

export function formatLaneResultValidationError(error: unknown): string {
	if (error instanceof z.ZodError) {
		const reasons: string[] = [];
		for (const issue of error.issues) {
			if (issue.code === "unrecognized_keys" && "keys" in issue) {
				const keys = (issue.keys as string[])
					.map((key) => `"${key}"`)
					.join(", ");
				reasons.push(
					`Unsupported key(s) ${keys} in TEDIX_LANE_RESULT; remove unsupported keys and put prose summaries above the JSON line.`,
				);
			} else if (issue.path[0] === "outcome") {
				reasons.push(
					'Invalid "outcome" discriminator; expected "completed", "incomplete", "landed_unverified", "waiting_on_user", "blocked", "deferred", "review_verdict", or "already_satisfied".',
				);
			} else if (issue.path.length > 0) {
				reasons.push(`Field "${issue.path.join(".")}": ${issue.message}.`);
			} else {
				reasons.push(issue.message);
			}
		}
		if (reasons.length) return [...new Set(reasons)].join(" ");
	}
	if (error instanceof SyntaxError)
		return `Invalid JSON in TEDIX_LANE_RESULT line (${error.message}); emit one single-line plain-text TEDIX_LANE_RESULT <json> with valid JSON.`;
	if (error instanceof Error) return error.message;
	return String(error);
}

export const LANE_RESULT_PREFIX = "TEDIX_LANE_RESULT";

function separateAttachedLaneResult(message: string): string {
	return message.replace(
		/(^|\n)(?!TEDIX_LANE_RESULT)([^\n]*?\.)(?=TEDIX_LANE_RESULT \{)/g,
		"$1$2\n",
	);
}

/** Bound the reply for telemetry without cutting off its result declaration. */
export function boundLaneResultMessage(
	message: string,
	keepPlainTextTail = false,
): string {
	message = separateAttachedLaneResult(message);
	const limit = 24_000;
	if (message.length <= limit) return message;
	const prose: string[] = [];
	let declaration: string | undefined;
	for (const line of message.split("\n")) {
		if (!line.startsWith(LANE_RESULT_PREFIX)) prose.push(line);
		else if (declaration !== undefined)
			return `${LANE_RESULT_PREFIX}\n${LANE_RESULT_PREFIX}`;
		else declaration = line;
	}
	if (declaration === undefined)
		return keepPlainTextTail ? message.slice(-limit) : message.slice(0, limit);
	// Keep an invalid declaration detectable if it exceeds the transport limit.
	if (declaration.length > MAX_LANE_FINAL_MESSAGE) return LANE_RESULT_PREFIX;
	const proseLimit = limit - declaration.length - 1;
	if (proseLimit <= 0) return declaration;
	const text = prose.join("\n").slice(0, proseLimit);
	return text ? `${text}\n${declaration}` : declaration;
}

export function parseLaneResult(
	message: string,
	warn = console.warn,
	admitted?: AdmittedFence,
): LaneResultDeclaration | undefined {
	const lines = separateAttachedLaneResult(message)
		.split("\n")
		.filter((line) => line.startsWith(LANE_RESULT_PREFIX));
	if (!lines.length) return;
	if (
		lines.length !== 1 ||
		lines[0]!.length > MAX_LANE_FINAL_MESSAGE ||
		!lines[0]!.startsWith(`${LANE_RESULT_PREFIX} `)
	)
		throw new Error(
			`Expected one bounded TEDIX_LANE_RESULT JSON line of at most ${MAX_LANE_FINAL_MESSAGE} characters`,
		);
	return parseResult(
		JSON.parse(lines[0]!.slice(LANE_RESULT_PREFIX.length + 1)),
		false,
		warn,
		admitted,
	);
}
