/**
 * Tedi routing for the learning feed: Clef picks the one live tedi whose
 * area plainly owns a lesson (or reply draft), else the lesson stays
 * personal.
 */

import { CLEF_FLASH_MODEL } from "@tedix/api-contract/constants/model-ids";
import type { Tedi } from "@tedix/db/schema/tedis";
import { type ClefModelId, type ClefQuestion, runClef } from "../lib/clef";
import { clip, text } from "./learning-feed-lessons";
import type { DecisionLessonDraft } from "./learning-feed-lessons";

/** Clef probability a tedi must reach before a lesson enters its brain. */
export const ROUTE_THRESHOLD = 0.75;
const ROUTE_MODEL = CLEF_FLASH_MODEL;
const ROUTE_MAX_TEDIS = 12;
const ROUTE_NONE = "none";

export interface LessonRouting {
	status: "routed" | "personal" | "unavailable";
	tediId: string | null;
	probability: number | null;
	/** The tedi Clef chose, even below the threshold; null for "none". */
	choiceTediId: string | null;
	model: ClefModelId;
}

/** Chooses the tedi that owns a lesson, or none. Injected in tests. */
export type LessonRouter = (
	lesson: DecisionLessonDraft,
	tedis: Tedi[],
) => Promise<LessonRouting>;

function tediCriterion(tedi: Tedi): string {
	const tags = (tedi.tags ?? []).filter((t) => typeof t === "string");
	const persona = text(tedi.personality ?? "");
	return clip(
		[
			`${tedi.displayName ?? tedi.name} (${tedi.slug})`,
			tags.length ? `tags: ${tags.join(", ")}` : "",
			persona ? `role: ${persona}` : "",
		]
			.filter(Boolean)
			.join("; "),
		400,
	);
}

/**
 * Tedis that may receive a lesson: the organization's live, org-scoped
 * workers, plus the owner's own personal tedi. Never another user's personal
 * tedi, never another organization's.
 */
export function routeCandidates(
	tedis: Tedi[],
	orgId: string,
	ownerUserId: string | null,
): Tedi[] {
	return tedis
		.filter(
			(t) =>
				t.organizationId === orgId &&
				!t.retiredAt &&
				(t.scope === "organization" ||
					(ownerUserId !== null && t.ownerUserId === ownerUserId)),
		)
		.slice(0, ROUTE_MAX_TEDIS);
}

/**
 * Pure decision step: the chosen tedi when Clef's choice is a candidate at or
 * above ROUTE_THRESHOLD, else personal.
 */
function routingFromChoice(
	choice: { choice: string; probabilities: Record<string, number> } | null,
	optionToTedi: ReadonlyMap<string, string>,
): LessonRouting {
	if (!choice)
		return {
			status: "unavailable",
			tediId: null,
			probability: null,
			choiceTediId: null,
			model: ROUTE_MODEL,
		};
	const probability = choice.probabilities[choice.choice] ?? 0;
	const tediId = optionToTedi.get(choice.choice) ?? null;
	return tediId && probability >= ROUTE_THRESHOLD
		? {
				status: "routed",
				tediId,
				probability,
				choiceTediId: tediId,
				model: ROUTE_MODEL,
			}
		: {
				status: "personal",
				tediId: null,
				probability,
				choiceTediId: tediId,
				model: ROUTE_MODEL,
			};
}

/**
 * The tedi among `tedis` that clearly owns a subject: Clef decides from the
 * tedis' own names, tags and personality, never a hardcoded roster. Below
 * ROUTE_THRESHOLD, or on any model failure, no tedi owns it. Shared by lesson
 * routing and reply-draft routing.
 */
export async function routeToOwningTedi(
	env: Parameters<typeof runClef>[0],
	input: {
		tedis: Tedi[];
		instructions: string;
		state: Record<string, unknown>;
		surface: string;
	},
): Promise<LessonRouting> {
	const optionToTedi = new Map<string, string>();
	const criteria: Record<string, string> = {};
	input.tedis.forEach((tedi, index) => {
		optionToTedi.set(`t${index + 1}`, tedi.id);
		criteria[`t${index + 1}`] = tediCriterion(tedi);
	});
	criteria[ROUTE_NONE] =
		"No single worker clearly owns this: personal, cross-cutting or unclear";
	const question: ClefQuestion = {
		type: "choice",
		instructions: input.instructions,
		criteria,
	};
	const result = await runClef(env, {
		modelId: ROUTE_MODEL,
		state: input.state,
		questions: { owner: question },
		surface: input.surface,
	});
	const answer = result.ok ? result.answers.owner : undefined;
	return routingFromChoice(
		answer?.type === "choice" ? answer : null,
		optionToTedi,
	);
}

/** Clef-backed router. Any model failure leaves the lesson personal. */
export function clefLessonRouter(
	env: Parameters<typeof runClef>[0],
): LessonRouter {
	return (lesson, tedis) =>
		routeToOwningTedi(env, {
			tedis,
			instructions:
				"A person made these decisions while working with an AI agent. Which AI worker's area of responsibility (for example engineering, finance, marketing) do they clearly belong to? Choose none unless one worker plainly owns the subject.",
			state: { lesson: lesson.content, scope: lesson.scope },
			surface: "learning-feed-routing",
		});
}
