import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import {
	Car,
	CheckCircle,
	Clock,
	Coffee,
	Dog,
	Package,
	ParkingCircle,
	Store,
	Truck,
	Utensils,
	Wifi,
	Wine,
} from "lucide-react";
import type * as React from "react";
import { type CurrencyCode, formatPrice } from "../../lib/price-utils";
import { cn } from "../../lib/utils";

const FEATURE_ICONS: Record<
	string,
	React.ComponentType<{ className?: string }>
> = {
	parking: ParkingCircle,
	wifi: Wifi,
	restaurant: Utensils,
	bar: Wine,
	pets: Dog,
	coffee: Coffee,
	car: Car,
	shipping: Truck,
	verified: CheckCircle,
	store: Store,
	package: Package,
	clock: Clock,
};

function ShippingInfo({
	shipping,
	currency,
}: {
	shipping: LayoutItem["shipping"];
	currency: string;
}) {
	const { cost, free, minDays, maxDays } = shipping ?? {};
	const isFreeShipping = free || cost === 0;
	const deliveryText =
		minDays && maxDays
			? minDays === maxDays
				? `${minDays}d delivery`
				: `${minDays}-${maxDays}d delivery`
			: minDays
				? `${minDays}+ days`
				: maxDays
					? `≤${maxDays}d delivery`
					: null;

	return (
		<div className="flex flex-wrap items-center gap-2 text-xs">
			{isFreeShipping ? (
				<span className="inline-flex items-center gap-1 font-medium text-success">
					<Truck className="h-3 w-3" />
					Free shipping
				</span>
			) : cost != null ? (
				<span className="inline-flex items-center gap-1 text-muted-foreground">
					<Truck className="h-3 w-3" />+
					{formatPrice(cost, (shipping?.currency ?? currency) as CurrencyCode)}{" "}
					shipping
				</span>
			) : null}

			{deliveryText && (
				<span className="inline-flex items-center gap-1 text-muted-foreground">
					<Clock className="h-3 w-3" />
					{deliveryText}
				</span>
			)}
		</div>
	);
}

export function PriceCardFeatureRows({
	result,
	currency,
}: {
	result: Pick<LayoutItem, "features" | "shipping" | "stock" | "offerCount">;
	currency: string;
}) {
	const { features, shipping, stock, offerCount } = result;
	const stockStatus = stock?.status;

	return (
		<>
			{features?.length ? (
				<div className="flex flex-wrap gap-x-3 gap-y-1">
					{features.slice(0, 4).map((feature) => {
						const IconComponent = feature.icon
							? FEATURE_ICONS[feature.icon.toLowerCase()]
							: null;
						return (
							<span
								key={feature.label}
								className="inline-flex items-center gap-1 text-muted-foreground text-xs"
							>
								{IconComponent && <IconComponent className="h-3 w-3" />}
								{feature.label}
							</span>
						);
					})}
				</div>
			) : null}

			{(shipping || stock) && (
				<div className="space-y-1.5">
					<ShippingInfo shipping={shipping} currency={currency} />
					{stockStatus && (
						<span
							className={cn(
								"inline-flex items-center gap-1 text-xs",
								stockStatus === "in_stock" && "text-success",
								stockStatus === "limited" && "text-warning",
								stockStatus === "out_of_stock" && "text-destructive",
							)}
						>
							{stockStatus === "in_stock" && (
								<>
									<CheckCircle className="h-3 w-3" />
									In Stock
								</>
							)}
							{stockStatus === "limited" && (
								<>
									<Package className="h-3 w-3" />
									Limited Stock
								</>
							)}
							{stockStatus === "out_of_stock" && (
								<>
									<Package className="h-3 w-3" />
									Out of Stock
								</>
							)}
						</span>
					)}
				</div>
			)}

			{offerCount && offerCount > 1 && (
				<span className="inline-flex items-center gap-1 text-muted-foreground text-xs">
					<Store className="h-3 w-3" />
					Compare {offerCount} offers
				</span>
			)}
		</>
	);
}
