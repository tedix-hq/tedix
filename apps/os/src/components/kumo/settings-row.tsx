import {
	createElement,
	type ComponentProps,
	type ComponentType,
	type ReactNode,
} from "react";
import { Card } from "@/components/kumo/card";
import { Grid, GridItem } from "@/components/kumo/grid";
import { IconFrame } from "@/components/kumo/icon-frame";
import { cn } from "@/lib/utils";

export function SettingsRows({
	className,
	...props
}: ComponentProps<typeof Card>) {
	return (
		<Card
			className={cn(
				"gap-0 divide-y divide-kumo-hairline overflow-visible p-0!",
				className,
			)}
			{...props}
		/>
	);
}

/**
 * A lone switch stays beside its title on phones; other controls stack. The
 * switch renders a hidden checkbox after itself, hence `nth-last-child(2)`.
 */
export function SettingsRow({
	icon,
	title,
	description,
	children,
	className,
}: {
	icon?: ComponentType<{ size?: number }> | ReactNode;
	title: ReactNode;
	description?: ReactNode;
	children?: ReactNode;
	className?: string;
}) {
	const iconContent =
		typeof icon === "function" ||
		(icon &&
			typeof icon === "object" &&
			"$$typeof" in icon &&
			(icon.$$typeof === Symbol.for("react.forward_ref") ||
				icon.$$typeof === Symbol.for("react.memo")))
			? createElement(icon as ComponentType<{ size?: number }>, { size: 18 })
			: icon;
	return (
		<Grid
			gap="sm"
			className={cn(
				"items-start px-4 py-4 sm:items-center sm:py-3",
				icon
					? "grid-cols-[2.25rem_minmax(0,1fr)] has-[>[data-slot=setting-row-control]>[role=switch]:first-child:nth-last-child(2)]:grid-cols-[2.25rem_minmax(0,1fr)_auto] sm:grid-cols-[2.25rem_minmax(0,1fr)_auto]"
					: "grid-cols-1 has-[>[data-slot=setting-row-control]>[role=switch]:first-child:nth-last-child(2)]:grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_auto]",
				className,
			)}
			data-slot="setting-row"
		>
			{icon ? <IconFrame>{iconContent}</IconFrame> : null}
			<GridItem className="[overflow-wrap:anywhere]">
				<div
					className="font-medium text-kumo-default type-tedix-body"
					data-slot="setting-row-title"
				>
					{title}
				</div>
				{description ? (
					<div
						className="mt-1 text-kumo-subtle type-tedix-label"
						data-slot="setting-row-description"
					>
						{description}
					</div>
				) : null}
			</GridItem>
			{children ? (
				<GridItem
					className={cn(
						"max-w-full justify-self-stretch [&>[role=switch]]:align-middle sm:col-span-1 sm:shrink-0 sm:justify-self-end",
						icon &&
							"col-start-2 has-[>[role=switch]:first-child:nth-last-child(2)]:col-start-3 sm:col-start-3",
					)}
					data-slot="setting-row-control"
				>
					{children}
				</GridItem>
			) : null}
		</Grid>
	);
}
