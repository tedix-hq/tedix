import type { ReactNode } from "react";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";

export function WorkspacePaneHeader({
	title,
	description,
	actions,
	children,
}: {
	title: string;
	description?: string;
	actions?: ReactNode;
	children?: ReactNode;
}) {
	return (
		<header className="workspace-pane-header sticky top-0 z-10 grid gap-2 border-b border-kumo-hairline bg-kumo-base px-4 py-3 md:px-6">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h2" role="section" tone="strong" className="m-0">
					{title}
				</Text>
				{actions}
			</div>
			{description && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					{description}
				</Text>
			)}
			{children}
		</header>
	);
}

export function WorkspacePaneSkeleton({ label }: { label: string }) {
	return (
		<div role="status">
			<span className="sr-only">{label}</span>
			<ListSkeleton />
		</div>
	);
}
