import { dayKey, formatDateTime } from "@/lib/time";
import { DeckCurationStateSchema } from "@tedix/api-contract/schemas/deck-curation";
import { osTimeZone } from "@/lib/format";
import { OS_COPY } from "@/shared/os-copy";
import { germanCopy } from "@/shared/os-copy-de";
import type { GetWorkInteractionResultSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import * as z from "zod";

type InteractionDetail = z.infer<typeof GetWorkInteractionResultSchema>;
type ResolvingResponse = InteractionDetail["resolvingResponse"];

export function resolvingResponseOf(detail: InteractionDetail | undefined) {
	return (
		detail?.resolvingResponse ??
		detail?.responses.data.find((response) => response.resolvesRequest)
	);
}

type NotUseful = NonNullable<
	ReturnType<typeof DeckCurationStateSchema.parse>["notUseful"]
>;

/** The person's own "Not useful" answer stored on a card, if they gave one. */
export function notUsefulAnswer(metadata: unknown): NotUseful | null {
	const curation =
		metadata && typeof metadata === "object"
			? (metadata as Record<string, unknown>).curation
			: undefined;
	return DeckCurationStateSchema.safeParse(curation).data?.notUseful ?? null;
}

const WithdrawalSchema = z.object({
	withdrawal: z.object({ cause: z.string(), at: z.string() }),
});

/** Why Tedix closed a question nobody answered, for the person who asked. */
export function questionWithdrawal(
	metadata: unknown,
): { line: string; at: string } | null {
	const withdrawal = WithdrawalSchema.safeParse(metadata).data?.withdrawal;
	if (!withdrawal) return null;
	switch (withdrawal.cause) {
		case "changed_sources":
			return {
				at: withdrawal.at,
				line:
					typeof metadata === "object" &&
					metadata !== null &&
					"recommendationWorkspaceId" in metadata
						? "A saved file changed before anyone answered. Ask for a decision on the new versions."
						: germanCopy(
								"The task changed after this was asked, so it can no longer be answered. Ask again if you still need an answer.",
								"Die Aufgabe wurde nach dieser Frage geändert. Sie kann nicht mehr beantwortet werden. Frage erneut, wenn du noch eine Antwort brauchst.",
							),
			};
		case "work_closed":
			return {
				at: withdrawal.at,
				line: germanCopy(
					"The task was completed or cancelled before anyone answered.",
					"Die Aufgabe wurde abgeschlossen oder abgebrochen, bevor jemand geantwortet hat.",
				),
			};
		default:
			return null;
	}
}

/** "08:44" today, "4 Nov, 08:44" on another day. */
export function answerTime(iso: string, now = new Date()): string {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "";
	const timeZone = osTimeZone();
	const day = (date: Date) => dayKey(date.toISOString(), timeZone);
	const time = formatDateTime(at, {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
	});
	return day(at) === day(now)
		? time
		: `${formatDateTime(at, { timeZone, day: "numeric", month: "short" })}, ${time}`;
}

/**
 * How a closed card reads to a person. A "Not useful" answer is the person's
 * decision and never looks like a card the asking agent withdrew.
 */
export function decisionOutcome(
	request: { metadata?: unknown },
	effectiveState: string,
	response?: ResolvingResponse,
): { label: string; line: string; note?: string } | null {
	const copy = OS_COPY.decisionDeck.outcome;
	const retirement = DeckCurationStateSchema.safeParse(
		(request.metadata as Record<string, unknown> | undefined)?.curation,
	).data?.retirement?.reason;
	if (effectiveState === "cancelled" && retirement === "reviewed") {
		const label = germanCopy("Reviewed", "Geprüft");
		return { label, line: label };
	}
	if (effectiveState === "cancelled" && retirement === "not_useful") {
		const label = germanCopy("Not useful", "Nicht hilfreich");
		return { label, line: label };
	}
	const notUseful = notUsefulAnswer(request.metadata);
	if (notUseful)
		return {
			label: copy.notNeeded,
			line: copy.notNeededLine(
				copy.reasons[notUseful.reason],
				notUseful.at ? answerTime(notUseful.at) : undefined,
			),
			...(notUseful.note ? { note: notUseful.note } : {}),
		};
	switch (effectiveState) {
		case "open":
			return null;
		case "resolved":
			if (
				response?.responseKind === "handoff_declined" ||
				response?.metadata.decisionChoice === "reject" ||
				response?.metadata.feedbackSignal === "rejected"
			)
				return { label: copy.declined, line: copy.declined };
			return { label: copy.answered, line: copy.answeredLine };
		case "expired": {
			const withdrawal = questionWithdrawal(request.metadata);
			if (withdrawal) return { label: copy.withdrawn, line: withdrawal.line };
			return { label: copy.expired, line: copy.expiredLine };
		}
		default:
			return { label: copy.withdrawn, line: copy.withdrawnLine };
	}
}
