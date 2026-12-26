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
import { needsYouLabel } from "@/lib/use-needs-you";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { workHref, type NeedsYouType } from "@/lib/work-home-search";
import { useNeedsYouList } from "./use-needs-you-list";

const needsYouHref = workHref({ tab: "needs-you" });

const actions: Record<NeedsYouType, { label: string; variant: BadgeVariant }> =
	{
		decisions: { label: "Decide", variant: "warning" },
		approvals: { label: "Approve", variant: "warning" },
		questions: { label: "Answer", variant: "warning" },
		proposed: { label: "Review", variant: "info" },
	};

/** Home and Inbox summarize the same queue as Work. */
export function NeedsYouCard({ limit }: { limit: number }) {
	const list = useNeedsYouList();
	const shown = list.rows.slice(0, limit);
	const pending = !list.ready || list.settling;
	const failed = list.failed || list.partial;
	return (
		<LayerCard data-needs-you="">
			<LayerCardSecondary className="flex min-w-0 flex-wrap items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-2">
					<Text as="h2" role="label" weight="semibold" tone="strong">
						Needs you
					</Text>
					{list.total > 0 && (
						<Badge variant="warning" className="tabular-nums">
							{needsYouLabel(list.total, list.more || failed || pending)}
						</Badge>
					)}
				</div>
				<Link href={needsYouHref} variant="navigation">
					Open in Work
				</Link>
			</LayerCardSecondary>
			<LayerCardPrimary className="p-0">
				{failed && (
					<LoadError
						title="Some requests could not be loaded"
						onRetry={list.retry}
					/>
				)}
				{shown.length > 0 ? (
					<ul className="m-0 grid list-none divide-y divide-kumo-hairline p-0">
						{shown.map((row) => {
							const { label, variant } = actions[row.type];
							return (
								<li key={row.key} className="min-w-0">
									<Link
										className="flex w-full min-w-0 items-center gap-3 rounded-none px-4 py-2.5"
										href={row.href}
										variant="collection"
									>
										<span className="min-w-0 flex-1 wrap-anywhere text-kumo-default type-tedix-control">
											{sanitizeUntrustedText(row.title)}
										</span>
										<Badge className="shrink-0" variant={variant}>
											{label}
										</Badge>
									</Link>
								</li>
							);
						})}
					</ul>
				) : list.total > 0 ? (
					<Text as="p" className="px-4 py-3" tone="secondary">
						Open Work to review the waiting proposals.
					</Text>
				) : pending && !failed ? (
					<div
						aria-busy="true"
						aria-label="Loading requests"
						className="px-4 py-3"
					>
						<ListSkeleton rows={2} rowClassName="h-10" />
					</div>
				) : !failed && !list.more ? (
					<Empty
						appearance="inline"
						className="px-4! py-4!"
						title="Nothing needs you"
					/>
				) : null}
			</LayerCardPrimary>
		</LayerCard>
	);
}
