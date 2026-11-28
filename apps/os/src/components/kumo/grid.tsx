import {
	Grid as KumoGrid,
	GridItem as KumoGridItem,
} from "@cloudflare/kumo/components/grid";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

type GridProps = ComponentProps<typeof KumoGrid>;
type GridItemProps = ComponentProps<typeof KumoGridItem>;

function Grid({ className, ...props }: GridProps) {
	return (
		<KumoGrid
			data-slot="grid"
			className={cn("min-w-0", className)}
			{...props}
		/>
	);
}

function GridItem({ className, ...props }: GridItemProps) {
	return (
		<KumoGridItem
			data-slot="grid-item"
			className={cn("min-w-0", className)}
			{...props}
		/>
	);
}

export { Grid, GridItem, type GridProps, type GridItemProps };
