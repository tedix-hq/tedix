import { useContext, useId, useRef, useState } from "react";
import type { ActivityFeedItem } from "@tedix/api-contract/schemas/os-activity-feed";
import type { FocusItem } from "@tedix/api-contract/utils/focus-feed";
import { useOsFormattingPreferences } from "@/lib/format";
import { OS_COPY } from "@/shared/os-copy";
import { DecisionRailContext } from "./decision-context-rail";
import {
	FeedCardActions,
	FeedCardFeedback,
	type FeedCardReaction,
} from "./focus-feed-card-actions";
import {
	FeedCardByline,
	FeedCardContext,
	FeedCardDetails,
	FeedCardReceipt,
	feedCardStory,
} from "./focus-feed-card-metadata";
import type { FocusRowAction } from "./focus-row-actions";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { WorkLayoutRegion } from "./work-layout";

export function FeedCard({
	item,
	actor,
	project,
	busy,
	onReact,
	onWork,
	onOpenDiscussion,
	rowActions = [],
}: {
	item: FocusItem;
	actor: string;
	project?: string;
	busy: boolean;
	onOpenDiscussion?: () => void;
	rowActions?: FocusRowAction[];
	onReact: FeedCardReaction;
	onWork: (item: ActivityFeedItem) => Promise<void>;
}) {
	useOsFormattingPreferences();
	const receiptId = `${useId()}-receipt`;
	const article = useRef<HTMLElement>(null);
	const [receipt, setReceipt] = useState(false);
	const rail = useContext(DecisionRailContext);
	const section = `feed-${item.id.replace(/[^a-zA-Z0-9_-]/g, "")}`;
	const identity =
		item.actorIdentity ??
		(item.tediId ? { type: "tedi" as const, id: item.tediId } : undefined);
	const source = { item, actor, identity };
	const { headline, detail, decisionHref } = feedCardStory(item, identity);
	const more = (
		<Button
			variant="ghost"
			size="sm"
			className="ft-more"
			aria-expanded={receipt}
			aria-controls={receiptId}
			onClick={() => {
				setReceipt((v) => !v);
				if (!receipt) void onReact(item, "why");
			}}
		>
			{receipt ? OS_COPY.feed.timeline.less : OS_COPY.feed.timeline.more}
		</Button>
	);
	return (
		<article
			ref={article}
			aria-label={item.sentence}
			className="fd-story min-w-0"
		>
			<div className="fd-story-body col-span-full grid">
				<WorkLayoutRegion
					region="post"
					slots={{
						author: <FeedCardByline {...source} project={project} />,
						headline: (
							<Link
								href={item.needsAction ? decisionHref : item.source}
								variant="record"
								className="ft-post-link"
								aria-label={
									item.needsAction
										? undefined
										: `Open ${item.attachment?.title ?? item.sentence}`
								}
							>
								<span className="ft-sentence">{headline}</span>
							</Link>
						),
						details: (
							<FeedCardDetails
								{...source}
								detail={detail}
								decisionHref={decisionHref}
								more={more}
							>
								<FeedCardFeedback item={item} busy={busy} onReact={onReact} />
							</FeedCardDetails>
						),
						discussion: (
							<FeedCardActions
								item={item}
								headline={headline}
								busy={busy}
								article={article}
								rowActions={rowActions}
								onReact={onReact}
								onWork={onWork}
								onOpenDiscussion={onOpenDiscussion}
								onWhy={() => rail?.openSection(section)}
							>
								<FeedCardReceipt {...source} id={receiptId} open={receipt} />
								{rail?.activeSection === section && (
									<FeedCardContext {...source} section={section} />
								)}
							</FeedCardActions>
						),
					}}
				/>
			</div>
		</article>
	);
}
