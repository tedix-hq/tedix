import { LayerCard } from "@/components/kumo/layer-card";
import {
	Page,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { NeedsYouCard } from "@/components/needs-you-card";
import { UnreadList } from "@/components/unread-list";

/** Everything new for the person, in one place: `/inbox`. */
export function UnreadPage() {
	return (
		<Page width="md">
			<PageHeader>
				<PageHeading>
					<PageTitle>Inbox</PageTitle>
					<PageDescription>
						What needs you comes first, then notices: chat messages, agent
						results and file changes.
					</PageDescription>
				</PageHeading>
			</PageHeader>
			<NeedsYouCard limit={10} />
			<LayerCard>
				<UnreadList page />
			</LayerCard>
		</Page>
	);
}
