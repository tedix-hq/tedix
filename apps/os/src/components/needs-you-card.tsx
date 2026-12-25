import type { DeckAskKind } from "@tedix/api-contract/schemas/attention";
import { LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Empty } from "@/components/kumo/empty";
import {
	LayerCard,
	LayerCardPrimary,
	LayerCardSecondary,
} from "@/components/kumo/layer-card";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { Text } from "@/components/kumo/text";
import { needsYouLabel, useNeedsYou } from "@/lib/use-needs-you";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { projectDecisionDeck } from "./decision-deck-projection";

export const DECISIONS_HREF = "/work?tab=needs-you&type=decisions";

/**
 * The plain status a person reads on each row: an agent either waits for an
 * answer or for a yes/no on something it prepared.
 */
const ASK_STATUS: Record<
	DeckAskKind,
	{ label: string; variant: BadgeVariant }
> = {
	answer: { label: "Awaiting input", variant: "warning" },
	decide: { label: "Awaiting input", variant: "warning" },
	task: { label: "Awaiting input", variant: "warning" },
	approve_draft: { label: "Pending approval", variant: "info" },
	send: { label: "Pending approval", variant: "info" },
	consent: { label: "Pending approval", variant: "info" },
};

/** Decisions, questions and approvals waiting on the person, newest order first. */
function useNeedsYouRows() {
	const needsYou = useNeedsYou();
	const { config, queue } = needsYou;
	const deck = config
		? projectDecisionDeck({
				config,
				mode: "decide",
				decisions: queue,
				history: [],
				learningModel: queue.learningModel,
				now: queue.now,
				timeZone: queue.timeZone,
			})
		: null;
	return { needsYou, rows: deck?.rows.sort(deck.compare) ?? [] };
}

/**
 * What waits on the person, as one card. Home shows the first few; Inbox
 * shows more. Both open the full list in Decisions.
 */
export function NeedsYouCard({ limit }: { limit: number }) {
	const { needsYou, rows } = useNeedsYouRows();
	const shown = rows.slice(0, limit);
	const hidden = rows.length - shown.length;
	// A pill on every row only helps when the rows differ.
	const mixed =
		new Set(shown.map((row) => ASK_STATUS[row.askKind].label)).size > 1;
	return (
		<LayerCard data-needs-you="">
			<LayerCardSecondary className="flex min-w-0 flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<Text as="h2" role="label" weight="semibold" tone="strong">
						Needs you
					</Text>
					{needsYou.ready && needsYou.count > 0 ? (
						<Badge variant="warning" className="tabular-nums">
							{needsYouLabel(needsYou.count, needsYou.more)}
						</Badge>
					) : null}
				</div>
				{needsYou.ready || (!needsYou.pending && !needsYou.failed) ? (
					<Link href={DECISIONS_HREF} variant="navigation">
						Open Decisions
					</Link>
				) : null}
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{needsYou.failed ? (
					<LoadError
						title="Decisions could not be loaded"
						onRetry={needsYou.retry}
					/>
				) : needsYou.pending ? (
					<div
						aria-busy="true"
						aria-label="Loading decisions"
						className="px-4 py-3"
					>
						<ListSkeleton rows={2} rowClassName="h-10" />
					</div>
				) : shown.length === 0 ? (
					<Empty
						appearance="inline"
						className="px-4! py-4!"
						title="Nothing needs you"
						description="Open Decisions to review questions and approvals."
					/>
				) : (
					<ul
						aria-label="Needs you"
						className="m-0 grid list-none grid-cols-[minmax(0,1fr)] divide-y divide-kumo-hairline p-0"
					>
						{shown.map((row) => {
							const status = ASK_STATUS[row.askKind];
							return (
								<li key={row.id}>
									<Link
										className="flex w-full min-w-0 items-center gap-3 rounded-none px-4 py-2.5"
										href={`${DECISIONS_HREF}#card=${encodeURIComponent(row.id)}`}
										variant="collection"
									>
										<span className="min-w-0 flex-1 wrap-anywhere text-kumo-default type-tedix-control">
											{sanitizeUntrustedText(row.label)}
										</span>
										{mixed ? (
											<Badge className="shrink-0" variant={status.variant}>
												{status.label}
											</Badge>
										) : null}
									</Link>
								</li>
							);
						})}
						{hidden > 0 ? (
							<li>
								<Link
									className="flex w-full min-w-0 items-center rounded-none px-4 py-2.5 text-kumo-subtle type-tedix-label"
									href={DECISIONS_HREF}
									variant="collection"
								>
									{hidden} more in Decisions
								</Link>
							</li>
						) : null}
					</ul>
				)}
			</LayerCardPrimary>
		</LayerCard>
	);
}
