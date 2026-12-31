import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { expiryLabel } from "./approval-expiry";
import { Text } from "@/components/kumo/text";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import { relativeTime, shortDeadline } from "@/lib/time";
import type { projectDecisionDeck } from "./decision-deck-projection";

type WaitingRow = ReturnType<typeof projectDecisionDeck>["rows"][number];

/**
 * The Deck's read-only overview: every card still waiting on the person, one
 * row each — Deck decisions, approvals and open factory cards from every card
 * sheet. Opening a row shows that card in the decide view; listing them here
 * records no verdict, skip or learning event.
 */
export function DeckWaitingList({
	rows,
	groupApprovals,
	onOpen,
	projectLabel,
	now,
}: {
	rows: readonly WaitingRow[];
	groupApprovals: boolean;
	onOpen: (cardId: string) => void;
	projectLabel: (id: string) => string | undefined;
	now: Date;
}) {
	const open = rows.filter((row) => row.kind !== "approval" || !row.expired);
	if (open.length === 0) return <Text>{OS_COPY.feed.nothingWaiting}</Text>;
	const inDigest = (row: WaitingRow) =>
		groupApprovals && row.kind === "approval" && row.urgency !== "now";
	const routine = open.filter(inDigest);
	const renderRow = (row: WaitingRow) => {
		const expiry =
			"runtimeApproval" in row
				? row.runtimeApproval?.expiresAt
				: "workApproval" in row
					? row.workApproval?.proposal.expiresAt
					: undefined;
		// An unresolved project shows nothing rather than its raw id.
		const project =
			row.project === "Unfiled" ? null : projectLabel(row.project);
		return (
			<li key={row.id}>
				<Button
					type="button"
					variant="outline"
					multiline
					onClick={() => onOpen(row.id)}
					className="w-full min-w-0 flex-col items-stretch gap-1 p-4 text-left whitespace-normal"
				>
					<span className="flex min-w-0 items-baseline justify-between gap-2">
						<Text
							as="span"
							role="caption"
							tone="secondary"
							className="truncate"
						>
							{[
								row.sourceLabel,
								project,
								"objective" in row && row.objective
									? `${OS_COPY.work.objective}: ${row.objective.title}`
									: null,
							]
								.filter(Boolean)
								.join(" · ")}
						</Text>
						{row.requestedAt && (
							<Text
								as="span"
								role="caption"
								tone="secondary"
								className="shrink-0"
							>
								{relativeTime(row.requestedAt, now)}
							</Text>
						)}
					</span>
					<Text as="span" className="min-w-0 break-words">
						{row.label}
					</Text>
					{row.kind === "approval" && row.urgency === "now" ? (
						<Badge variant="warning">Urgent</Badge>
					) : null}
					{expiry ? (
						<Text as="span" role="caption" tone="secondary">
							{expiryLabel(expiry, now)}
						</Text>
					) : null}
					{(row.costOfWaiting || row.deadline) && (
						<span className="flex min-w-0 flex-wrap items-center gap-2">
							{row.overdue && (
								<Badge variant="warning">{decisionText("Overdue")}</Badge>
							)}
							{row.expired && (
								<Badge variant="secondary">{decisionText("Expired")}</Badge>
							)}
							<Text as="span" role="caption" tone="secondary">
								{[
									row.deadline &&
										`${decisionText("Due")} ${shortDeadline(row.deadline, now)}`,
									// A cost line that only repeats the date adds nothing.
									row.costOfWaiting &&
										!(
											row.deadline &&
											row.costOfWaiting.includes(row.deadline.slice(0, 10))
										) &&
										`${OS_COPY.feed.waiting}: ${row.costOfWaiting}`,
								]
									.filter(Boolean)
									.join(" · ")}
							</Text>
						</span>
					)}
				</Button>
			</li>
		);
	};
	return (
		<div className="grid gap-2" data-deck-waiting>
			<ul
				className="grid gap-2"
				aria-label={decisionText("Everything waiting")}
			>
				{open.filter((row) => !inDigest(row)).map(renderRow)}
			</ul>
			{routine.length > 0 ? (
				<Collapsible>
					<CollapsibleDefaultTrigger>
						Waiting requests ({routine.length})
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<ul className="grid gap-2" aria-label="Routine approvals">
							{routine.map(renderRow)}
						</ul>
					</CollapsibleDefaultContent>
				</Collapsible>
			) : null}
		</div>
	);
}
