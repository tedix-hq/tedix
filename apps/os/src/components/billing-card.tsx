import { useId, type ReactNode } from "react";
import {
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
} from "@/components/kumo/page";
import { Skeleton } from "@/components/kumo/skeleton";
import { cn } from "@/lib/utils";

/**
 * One named Billing section: a heading with its description and actions,
 * then the body on the page canvas. Billing follows the settings archetype,
 * so a section is not wrapped in a card.
 */
export function BillingCard({
	title,
	description,
	actions,
	children,
	bodyClassName,
}: {
	title: string;
	description?: string;
	actions?: ReactNode;
	children: ReactNode;
	bodyClassName?: string;
}) {
	const titleId = useId();
	return (
		<SettingsSection aria-labelledby={titleId}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id={titleId}>{title}</SectionTitle>
					{description ? (
						<SectionDescription>{description}</SectionDescription>
					) : null}
				</SectionHeading>
				{actions ? <SectionActions>{actions}</SectionActions> : null}
			</SectionHeader>
			<div className={cn("min-w-0", bodyClassName, "p-0")}>{children}</div>
		</SettingsSection>
	);
}

export function BillingCardSkeleton({ label }: { label: string }) {
	return (
		<div className="grid gap-3 py-2" role="status" aria-label={label}>
			<Skeleton className="h-6 w-1/3" />
			<Skeleton className="h-4 w-2/3" />
			<Skeleton className="h-4 w-1/2" />
		</div>
	);
}
