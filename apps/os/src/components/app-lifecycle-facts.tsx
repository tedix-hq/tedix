import type { App } from "@tedix/api-contract/schemas/app";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ReactNode } from "react";
import { cn } from "@/components/kumo/cn";
import { Text } from "@/components/kumo/text";

export function appConnectionRows(
	app: Pick<App, "id" | "slug" | "metadata">,
	rows: ConnectionInventoryRow[],
): ConnectionInventoryRow[] {
	const aggregateSlugs = new Set(
		(app.metadata?.mcpConfig?.aggregateApps ?? []).map((entry) =>
			entry.slug.trim().toLowerCase(),
		),
	);
	return rows.filter((row) =>
		row.references.some(
			(reference) =>
				reference.appId === app.id ||
				reference.appSlug === app.slug ||
				aggregateSlugs.has(reference.appSlug.trim().toLowerCase()),
		),
	);
}

export function LifecycleFact({
	label,
	value,
	hint,
	className,
}: {
	label: string;
	value: string;
	/** Shown only when the state needs someone to act. */
	hint?: string | null;
	className?: string;
}) {
	return (
		<div
			className={cn(
				"grid min-w-0 content-start gap-0.5 px-3 py-2.5",
				className,
			)}
		>
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<dd className="m-0 grid gap-0.5">
				<Text as="strong" weight="medium">
					{value}
				</Text>
				{hint ? (
					<Text as="span" role="body" tone="secondary">
						{hint}
					</Text>
				) : null}
			</dd>
		</div>
	);
}

export function LifecycleExplanation({
	label,
	children,
}: {
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="grid gap-0.5">
			<Text as="dt" role="label" tone="secondary">
				{label}
			</Text>
			<Text as="dd" role="body" className="m-0">
				{children}
			</Text>
		</div>
	);
}
