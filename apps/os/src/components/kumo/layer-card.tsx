import { LayerCard as KumoLayerCard } from "@cloudflare/kumo/components/layer-card";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

type LayerCardProps = ComponentProps<typeof KumoLayerCard>;

function LayerCard({ className, ...props }: LayerCardProps) {
	return (
		<KumoLayerCard
			data-slot="layer-card"
			className={cn("min-w-0 overflow-hidden", className)}
			{...props}
		/>
	);
}

function LayerCardSecondary({
	className,
	...props
}: ComponentProps<typeof KumoLayerCard.Secondary>) {
	return (
		<KumoLayerCard.Secondary
			data-slot="layer-card-secondary"
			className={cn("min-w-0", className)}
			{...props}
		/>
	);
}

function LayerCardPrimary({
	className,
	...props
}: ComponentProps<typeof KumoLayerCard.Primary>) {
	return (
		<KumoLayerCard.Primary
			data-slot="layer-card-primary"
			className={cn("min-w-0", className)}
			{...props}
		/>
	);
}

export { LayerCard, LayerCardPrimary, LayerCardSecondary, type LayerCardProps };
