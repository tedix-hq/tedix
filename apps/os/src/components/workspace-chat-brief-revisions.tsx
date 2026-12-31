import {
	AREA_BRIEF_KEY,
	type WorkspaceBrief,
} from "@tedix/api-contract/schemas/memory-revision";
import { formatDateTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";

function memoryText(value: unknown) {
	if (typeof value === "string") return value;
	if (
		value &&
		typeof value === "object" &&
		"lesson" in value &&
		typeof value.lesson === "string"
	)
		return value.lesson;
	return JSON.stringify(value, null, 2);
}

export function WorkspaceChatBriefRevisions({
	brief,
	onReview,
	reviewPending,
	reviewError,
	onUpdate,
}: {
	brief: WorkspaceBrief;
	onReview?: (input: {
		revisionId: string;
		decision: "approve" | "reject";
	}) => void;
	reviewPending: boolean;
	reviewError: boolean;
	onUpdate?: () => void;
}) {
	const { approvedBrief, approvedKeys, pending, pendingCount } = brief;
	const summary = germanCopy("Summary", "Zusammenfassung");
	const waiting = germanCopy(
		"Waiting for your review",
		"Wartet auf deine Prüfung",
	);
	return (
		<>
			<section className="grid gap-1" aria-label={summary}>
				<Text as="h3" role="label">
					{summary}
				</Text>
				{approvedBrief ? (
					<>
						<p className="whitespace-pre-wrap break-words">
							{memoryText(approvedBrief.value)}
						</p>
						<Text role="caption" tone="secondary">
							{germanCopy("Updated", "Aktualisiert")}{" "}
							{formatDateTime(
								approvedBrief.reviewedAt ?? approvedBrief.writtenAt,
							)}
						</Text>
					</>
				) : (
					<Text role="caption" tone="secondary">
						{germanCopy(
							"No summary yet. It holds the goal, decisions and open questions for this workspace.",
							"Noch keine Zusammenfassung. Hier stehen das Ziel, die Entscheidungen und die offenen Fragen dieses Arbeitsbereichs.",
						)}
					</Text>
				)}
				{onUpdate && (
					<div>
						<Button size="sm" variant="outline" onClick={onUpdate}>
							{approvedBrief
								? germanCopy(
										"Update the summary from this chat",
										"Zusammenfassung anhand dieses Chats aktualisieren",
									)
								: germanCopy(
										"Write a summary from this chat",
										"Zusammenfassung aus diesem Chat erstellen",
									)}
						</Button>
					</div>
				)}
			</section>
			<section className="grid gap-2" aria-label={waiting}>
				<Text as="h3" role="label">
					{waiting}
				</Text>
				<Text role="caption" tone="secondary">
					{pendingCount
						? germanCopy(
								`${pendingCount} to review`,
								`${pendingCount} zu prüfen`,
							)
						: germanCopy("Nothing to review", "Nichts zu prüfen")}{" "}
					·{" "}
					{germanCopy(
						`${approvedKeys} ${approvedKeys === 1 ? "note" : "notes"} in use`,
						`${approvedKeys} ${approvedKeys === 1 ? "Notiz" : "Notizen"} in Verwendung`,
					)}
				</Text>
				{pending.map((proposal) => {
					const value = proposal.value;
					const workId =
						value &&
						typeof value === "object" &&
						"workItemId" in value &&
						typeof value.workItemId === "string"
							? value.workItemId
							: null;
					return (
						<div
							key={proposal.revisionId}
							className="grid gap-1 rounded-lg bg-kumo-tint p-3"
						>
							<h4 className="type-tedix-label">
								{proposal.key === AREA_BRIEF_KEY
									? germanCopy("New summary", "Neue Zusammenfassung")
									: germanCopy("Suggested note", "Vorgeschlagene Notiz")}
							</h4>
							<p className="whitespace-pre-wrap break-words">
								{memoryText(value)}
							</p>
							{workId && (
								<Link href={`/work/items/${encodeURIComponent(workId)}`}>
									{germanCopy(
										"Open the task this came from",
										"Zugehörige Aufgabe öffnen",
									)}
								</Link>
							)}
							{onReview && (
								<div className="flex gap-2">
									<Button
										size="sm"
										disabled={reviewPending}
										onClick={() =>
											onReview({
												revisionId: proposal.revisionId,
												decision: "approve",
											})
										}
									>
										{germanCopy("Approve", "Freigeben")}
									</Button>
									<Button
										size="sm"
										variant="outline"
										disabled={reviewPending}
										onClick={() =>
											onReview({
												revisionId: proposal.revisionId,
												decision: "reject",
											})
										}
									>
										{germanCopy("Reject", "Ablehnen")}
									</Button>
								</div>
							)}
						</div>
					);
				})}
				{pendingCount > pending.length && (
					<Text role="caption" tone="secondary">
						{germanCopy(
							`Showing the latest ${pending.length}.`,
							`Die neuesten ${pending.length} werden angezeigt.`,
						)}
					</Text>
				)}
				{reviewError && (
					<p role="alert">
						{germanCopy(
							"Could not save your review. Try again.",
							"Deine Entscheidung konnte nicht gespeichert werden. Versuche es erneut.",
						)}
					</p>
				)}
			</section>
		</>
	);
}
