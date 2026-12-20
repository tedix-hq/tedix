import type { ReactNode } from "react";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";

export function WidgetLoading() {
	return (
		<PageShell isPending width="full">
			<div
				role="status"
				aria-label="Loading website chat settings"
				aria-busy="true"
				className="grid gap-4"
			>
				<Skeleton className="h-10 w-96 max-w-full" />
				<Skeleton className="h-24 w-full" />
				<Skeleton className="h-40 w-full" />
			</div>
		</PageShell>
	);
}

export function WidgetSection({
	title,
	description,
	children,
}: {
	title: string;
	description: string;
	children: ReactNode;
}) {
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>{title}</SectionTitle>
					<SectionDescription>{description}</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{children}
		</PageSection>
	);
}
