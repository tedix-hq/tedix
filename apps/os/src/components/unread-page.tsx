import { DECK_ASK_LABELS } from "@tedix/api-contract/utils/deck-ask";
import {
	Page,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { UnreadList } from "@/components/unread-list";
import { needsYouLabel, useNeedsYou } from "@/lib/use-needs-you";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { projectDecisionDeck } from "./decision-deck-projection";

const DECISIONS_HREF = "/work?view=deck";

/** Everything new for the person, in one place: `/inbox`. */
export function UnreadPage() {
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
	const rows = deck?.rows.sort(deck.compare) ?? [];
	return (
		<Page width="md">
			<div className="grid min-w-0 gap-4">
				<PageHeader>
					<PageHeading>
						<PageTitle>Inbox</PageTitle>
						<PageDescription>
							What needs you comes first, then notices: chat messages, agent
							results and file changes.
						</PageDescription>
					</PageHeading>
				</PageHeader>
				<Surface
					tier="panel"
					className="min-w-0 overflow-hidden"
					data-needs-you
				>
					<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 py-3">
						<Text as="p" className="m-0" role="label">
							{!needsYou.ready
								? "Checking what needs you…"
								: needsYou.count === 0
									? "Nothing needs you"
									: `${needsYouLabel(needsYou.count, needsYou.more)} need you`}
						</Text>
						{rows.length > 0 ? (
							<Link href={DECISIONS_HREF}>Open Decisions</Link>
						) : null}
					</div>
					{rows.length > 0 ? (
						<ul
							aria-label="Needs you"
							className="m-0 list-none divide-y divide-kumo-hairline border-t border-kumo-hairline p-0"
						>
							{rows.map((row) => (
								<li key={row.id}>
									<Link
										className="flex w-full min-w-0 flex-col items-start justify-center gap-1 rounded-none px-4 py-2"
										href={`${DECISIONS_HREF}#card=${encodeURIComponent(row.id)}`}
										variant="collection"
									>
										<span className="wrap-anywhere type-tedix-control">
											{sanitizeUntrustedText(row.label)}
										</span>
										<span className="text-kumo-subtle type-tedix-caption">
											{DECK_ASK_LABELS[row.askKind]}
										</span>
									</Link>
								</li>
							))}
						</ul>
					) : null}
				</Surface>
				<Surface tier="panel" className="min-w-0 overflow-hidden">
					<UnreadList page />
				</Surface>
			</div>
		</Page>
	);
}
