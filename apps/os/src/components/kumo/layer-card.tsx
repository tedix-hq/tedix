import { LayerCard as KumoLayerCard } from "@cloudflare/kumo/components/layer-card";
import type { ComponentProps } from "react";

import { cn } from "../../lib/utils";

/*
 * One bounded surface, not Kumo's inset card inside a tinted card: the header
 * and body share the background and a hairline separates them.
 */
const DIVIDER = "[*+&]:border-t [*+&]:border-kumo-hairline";
// An error fills the body edge to edge instead of boxing itself inside it.
const FLAT_ERROR =
	"[&>[role=alert]]:m-0 [&>[role=alert]]:w-full [&>[role=alert]]:rounded-none [&>[role=alert]]:border-0 [&>[role=alert]]:px-4";

type LayerCardProps = ComponentProps<typeof KumoLayerCard>;

function LayerCard({ className, ...props }: LayerCardProps) {
	return (
		<KumoLayerCard
			data-slot="layer-card"
			className={cn(
				"min-w-0 overflow-hidden rounded-xl bg-kumo-base ring-kumo-line",
				className,
			)}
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
			className={cn(
				"my-0 min-h-11 min-w-0 bg-transparent px-4 py-0.5 [&>a:last-child]:-mr-2",
				DIVIDER,
				className,
			)}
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
			className={cn(
				"min-w-0 rounded-none p-4 ring-0",
				DIVIDER,
				FLAT_ERROR,
				className,
			)}
			{...props}
		/>
	);
}

export { LayerCard, LayerCardPrimary, LayerCardSecondary, type LayerCardProps };
