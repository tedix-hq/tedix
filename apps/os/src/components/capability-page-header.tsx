import type { ReactNode } from "react";
import {
	CapabilityNavigation,
	type CapabilityView,
} from "@/components/capability-navigation";
import {
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";

export function CapabilityPageHeader({
	active,
	title,
	description,
	children,
}: {
	active: Exclude<CapabilityView, "skills">;
	title: string;
	description: string;
	children: ReactNode;
}) {
	return (
		<div className="grid min-w-0 gap-4">
			<CapabilityNavigation active={active} />
			<PageHeader divided>
				<PageHeading>
					<PageTitle>{title}</PageTitle>
					<PageDescription>{description}</PageDescription>
				</PageHeading>
				<PageActions className="max-sm:ms-0">{children}</PageActions>
			</PageHeader>
		</div>
	);
}
