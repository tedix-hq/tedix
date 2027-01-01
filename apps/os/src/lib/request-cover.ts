import type { RequestCover } from "@tedix/api-contract/schemas/work-interaction-queries";
import { formatDateTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";

const HALF_DAY_MS = 12 * 3_600_000;

const day = (at: number) =>
	formatDateTime(at, { day: "numeric", month: "long" });

/**
 * An instant on the last day a cover really covers. A cover ends at a midnight,
 * which in another time zone can fall an hour into the next day; that sliver
 * does not count. A cover ending today still reads as today.
 */
export function coverLastInstant(until: string, now = Date.now()) {
	const end = Date.parse(until);
	return Math.min(Math.max(end - HALF_DAY_MS, now), end - 1);
}

export const coverThrough = (until: string) => day(coverLastInstant(until));

export const coverFrom = (from: string) => day(Date.parse(from));

/** The server's reasons for keeping a request with its person, in German. */
const STAYS_GERMAN: Record<string, string> = {
	"Only an owner or admin can answer for someone else.":
		"Nur Inhaber und Admins können für andere antworten.",
	"It comes from a private agent session.":
		"Sie stammt aus einer privaten Agent-Sitzung.",
	"The covering teammate asked it.": "Die Vertretung hat sie selbst gestellt.",
	"It asks for a step only the person asked can take.":
		"Den Schritt kann nur die gefragte Person ausführen.",
	"It is an approval.": "Es ist eine Freigabe.",
	"It needs a sign-in or a secret.":
		"Dafür ist eine Anmeldung oder ein Geheimnis nötig.",
	"Consent, money, outside messages, legal matters and deleting data are never covered.":
		"Einwilligungen, Geld, Nachrichten nach außen, Rechtliches und das Löschen von Daten werden nie vertreten.",
	"It asks to take something on, not to answer or review.":
		"Es geht um eine Zusage, nicht um eine Antwort oder Prüfung.",
};

/** Who may answer while someone is away, from the reader's side. */
export function requestCoverLine(cover: RequestCover): string {
	const through = coverThrough(cover.until);
	const stays =
		cover.stays &&
		germanCopy(cover.stays, STAYS_GERMAN[cover.stays] ?? cover.stays);
	if (cover.covering)
		return stays
			? germanCopy(
					`Stays with ${cover.awayName}. ${stays}`,
					`Bleibt bei ${cover.awayName}. ${stays}`,
				)
			: germanCopy(
					`Covering for ${cover.awayName} through ${through}. Your answer is saved in your name.`,
					`Du vertrittst ${cover.awayName} bis einschließlich ${through}. Deine Antwort wird unter deinem Namen gespeichert.`,
				);
	return stays
		? germanCopy(
				`Stays with you while ${cover.coverName} covers. ${stays}`,
				`Bleibt bei dir, während ${cover.coverName} dich vertritt. ${stays}`,
			)
		: germanCopy(
				`${cover.coverName} can also answer this, through ${through}.`,
				`${cover.coverName} kann das bis einschließlich ${through} auch beantworten.`,
			);
}

/** Who an answer was given for, when a covering teammate gave it. */
export function coveredForName(metadata: Record<string, unknown>) {
	const covered = metadata.coveredFor;
	return covered &&
		typeof covered === "object" &&
		"name" in covered &&
		typeof covered.name === "string"
		? covered.name
		: null;
}
