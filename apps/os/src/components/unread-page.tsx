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

/** Everything new for the person, in one place: `/inbox`. */
export function UnreadPage() {
	const needsYou = useNeedsYou();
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
					className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 py-3"
					data-needs-you
				>
					<Text as="p" className="m-0" role="label">
						{!needsYou.ready
							? "Checking what needs you…"
							: needsYou.count === 0
								? "Nothing needs you"
								: `${needsYouLabel(needsYou.count, needsYou.more)} need you`}
					</Text>
					{needsYou.ready && needsYou.count > 0 ? (
						<Link href="/work?view=deck">Open Decisions</Link>
					) : null}
				</Surface>
				<Surface tier="panel" className="min-w-0 overflow-hidden">
					<UnreadList page />
				</Surface>
			</div>
		</Page>
	);
}
