import type { useApprovalInbox } from "@/components/approval-inbox";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { expiryLabel } from "./approval-expiry";
import { MutationError } from "./work-operations-shared";

export function ExpiredRequests({
	inbox,
}: {
	inbox: ReturnType<typeof useApprovalInbox>;
}) {
	return (
		<PageSection aria-labelledby="expired-approvals-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="expired-approvals-title">
						Expired · {inbox.expired.length}
					</SectionTitle>
					<SectionDescription>
						No one answered in time, so these did not run.
					</SectionDescription>
				</SectionHeading>
				<SectionActions>
					<Button
						disabled={inbox.clearExpired.isPending}
						onClick={() => inbox.clearExpired.mutate()}
						size="sm"
						variant="secondary"
					>
						Clear expired
					</Button>
				</SectionActions>
			</SectionHeader>
			<Collection aria-labelledby="expired-approvals-title">
				{inbox.expired.map((item) => (
					<li className="grid gap-1 px-4 py-2" key={item.key}>
						<Badge className="w-fit" variant="outline">
							{item.expiresAt ? (
								<time dateTime={item.expiresAt}>
									{expiryLabel(item.expiresAt)}
								</time>
							) : (
								"Expired"
							)}
						</Badge>
						<Text as="span" className="wrap-anywhere" role="label">
							{sanitizeUntrustedText(item.title)}
						</Text>
					</li>
				))}
			</Collection>
			<MutationError error={inbox.clearExpired.error} />
		</PageSection>
	);
}
