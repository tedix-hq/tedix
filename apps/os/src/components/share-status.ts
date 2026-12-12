import type { osApi } from "@/lib/api";
import { formatNameList } from "@/lib/format";
import { relativeTime } from "@/lib/time";
import type { OsShareLink } from "@tedix/api-contract/contracts/os-shares";

export type ShareLinkStatus = "active" | "off" | "expired" | "revoked";

export function shareStatus(
	share: Pick<OsShareLink, "expiresAt" | "revokedAt" | "disabledAt"> &
		Pick<Partial<OsShareLink>, "stoppedByPrivateWorkspace">,
	now: Date = new Date(),
): ShareLinkStatus {
	if (share.revokedAt !== null) return "revoked";
	// A link from before "off" existed has no disabledAt at all; it is active.
	// A link its workspace's privacy stopped is off until turned back on.
	if (share.disabledAt || share.stoppedByPrivateWorkspace) return "off";
	if (
		share.expiresAt !== null &&
		Date.parse(share.expiresAt) <= now.getTime()
	) {
		return "expired";
	}
	return "active";
}

export function shareStatusVariant(
	status: ShareLinkStatus,
): "success" | "warning" | "secondary" {
	if (status === "active") return "success";
	if (status === "expired") return "warning";
	return "secondary";
}

export function shareExpiryLabel(
	share: Pick<OsShareLink, "expiresAt" | "revokedAt" | "disabledAt">,
): string {
	if (share.expiresAt === null) return "never expires";
	const verb = shareStatus(share) === "expired" ? "expired" : "expires";
	return `${verb} ${relativeTime(share.expiresAt)}`;
}

/** Server messages are written for people; bare status words are not. */
export function shareErrorText(error: unknown, fallback: string): string {
	const message = error instanceof Error ? error.message.trim() : "";
	// "Not Found", "Forbidden", "fetch failed": a status, not an explanation.
	return message.split(/\s+/).length >= 4
		? message
		: `${fallback} Try again later.`;
}

/** What the server says a change would do, before it is made. */
export type ShareImpact = Awaited<
	ReturnType<typeof osApi.osShares.shares.previewChange>
>;

function countPeople(count: number): string {
	return count === 1 ? "1 person" : `${count} people`;
}

/** "3 people and anyone with the link", or null when the set is empty. */
function audienceText(
	audience: ShareImpact["loses"],
	organization: string,
): string | null {
	const parts = [
		audience.people > 0 ? countPeople(audience.people) : null,
		audience.organization ? `people in ${organization}` : null,
		audience.anyoneWithLink ? "anyone with the link" : null,
	].filter((part): part is string => part !== null);
	if (parts.length === 0) return null;
	const text = formatNameList(parts);
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/** True when the change takes access away from someone. */
export function impactNarrows(impact: ShareImpact): boolean {
	return (
		impact.loses.people > 0 ||
		impact.loses.organization ||
		impact.loses.anyoneWithLink
	);
}

/**
 * The effect of a sharing change in plain sentences: who loses access, who
 * gains it, who is left, and who keeps it another way. The numbers are the
 * server's; `done` switches to the past tense for the notice after a change.
 */
export function shareImpactSentences(
	impact: ShareImpact,
	options: { noun: string; organization: string; done?: boolean },
): string[] {
	const { noun, organization, done } = options;
	const sentences: string[] = [];
	const loses = audienceText(impact.loses, organization);
	if (loses)
		sentences.push(
			done
				? `${loses} can no longer open this ${noun}.`
				: `${loses} will no longer be able to open this ${noun}.`,
		);
	const gains = audienceText(impact.gains, organization);
	if (gains)
		sentences.push(
			`${gains} ${done ? "can now" : "will be able to"} open this ${noun}${
				impact.gains.anyoneWithLink ? ", without signing in" : ""
			}.`,
		);
	if (done) return sentences;
	const left = loses ? audienceText(impact.remaining, organization) : null;
	if (left) sentences.push(`Still able to open it: ${left.toLowerCase()}.`);
	if (impact.keepThroughWorkspace > 0)
		sentences.push(
			`${countPeople(impact.keepThroughWorkspace)} on the invite list still ${
				impact.keepThroughWorkspace === 1 ? "opens" : "open"
			} it through the workspace.`,
		);
	if (impact.openNow > 0)
		sentences.push(
			impact.openNow === 1
				? "It is open in 1 place right now; that closes."
				: `It is open in ${impact.openNow} places right now; those close.`,
		);
	if (sentences.length === 0)
		sentences.push(`Nobody's access to this ${noun} changes.`);
	return sentences;
}
