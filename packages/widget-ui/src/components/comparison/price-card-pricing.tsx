import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { TrendingDown, TrendingUp } from "lucide-react";
import {
	type CurrencyCode,
	formatPrice,
	getCurrencySymbol,
} from "../../lib/price-utils";
import { cn } from "../../lib/utils";
import { Badge } from "../badge";

export function SavingsBadge({
	savings,
	currency,
}: {
	savings: LayoutItem["savings"];
	currency: string;
}) {
	const { percentage, amount } = savings ?? {};
	const displayText = percentage
		? `-${Math.round(percentage)}%`
		: amount
			? `-${getCurrencySymbol(currency as CurrencyCode)}${Math.round(amount).toLocaleString()}`
			: null;

	if (!displayText) return null;

	return (
		<span className="absolute top-2 left-2 z-10 rounded-md bg-destructive font-bold text-white px-1.5 py-0.5 text-xs">
			{displayText}
		</span>
	);
}

export function PriceCardPricing({
	price,
	priceTrend,
	currency,
	pricePrefix,
	priceUnit,
	showTaxNote,
	isBestPrice,
	compact,
}: {
	price: LayoutItem["price"];
	priceTrend: unknown;
	currency: string;
	pricePrefix?: string;
	priceUnit?: string;
	showTaxNote: boolean;
	isBestPrice?: boolean;
	compact: boolean;
}) {
	return (
		<div className="flex items-baseline justify-between">
			<div>
				{price?.amount != null ? (
					<>
						<div className="flex items-baseline gap-1">
							{!compact && pricePrefix && (
								<span className="text-muted-foreground text-sm">
									{pricePrefix}
								</span>
							)}
							<div className="flex items-center gap-2">
								<span
									className={cn(
										"font-bold",
										compact ? "text-lg" : "text-2xl",
										isBestPrice && "text-success",
									)}
								>
									{price.formatted ||
										formatPrice(price.amount, currency as CurrencyCode)}
								</span>
								{!compact && priceTrend === "down" && (
									<TrendingDown className="h-4 w-4 text-success" />
								)}
								{!compact && priceTrend === "up" && (
									<TrendingUp className="h-4 w-4 text-destructive" />
								)}
							</div>
							{!compact && priceUnit && (
								<span className="text-muted-foreground text-sm">
									{priceUnit}
								</span>
							)}
						</div>
						{!compact && price.original && (
							<p className="text-muted-foreground text-sm line-through">
								{formatPrice(price.original, currency as CurrencyCode)}
							</p>
						)}
						{!compact && showTaxNote && (
							<p className="text-muted-foreground text-xs">
								Includes taxes and fees
							</p>
						)}
					</>
				) : (
					<span className="text-muted-foreground text-sm">
						Price not available
					</span>
				)}
			</div>
			{!compact && isBestPrice && price?.amount != null && (
				<Badge variant="success" size="sm">
					Best Price
				</Badge>
			)}
		</div>
	);
}
