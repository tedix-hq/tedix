import { CheckCircle, Star } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { formatPrice } from "../../lib/price-utils";
import { cn } from "../../lib/utils";
import { LAYOUT_SPRING_TRANSITION } from "./constants";

interface DefaultCompareTableProps<T extends LayoutItem> {
	items: T[];
	currency: string;
	locale: string;
	/** Empty state text (defaults to "No items selected for comparison") */
	noItemsSelectedText?: string;
}

export function DefaultCompareTable<T extends LayoutItem>({
	items,
	currency,
	locale,
	noItemsSelectedText = "No items selected for comparison",
}: DefaultCompareTableProps<T>) {
	if (items.length === 0) {
		return (
			<div className="py-12 text-center">
				<p className="text-muted-foreground">{noItemsSelectedText}</p>
			</div>
		);
	}

	let bestPrice = Infinity;
	for (const item of items) {
		const amount = item.price?.amount;
		if (amount != null && Number.isFinite(amount)) {
			bestPrice = Math.min(bestPrice, amount);
		}
	}

	// Helper to get shipping display
	const getShippingDisplay = (item: T) => {
		// Structured field from upstream shopping MCP providers.
		if (item.shipping?.free || item.shipping?.cost === 0) {
			return <span className="font-medium text-success">Free</span>;
		}
		if (item.shipping?.cost != null) {
			return (
				<span>
					{currency}
					{item.shipping.cost.toFixed(2)}
				</span>
			);
		}
		return <span className="text-muted-foreground">—</span>;
	};

	// Helper to get delivery display
	const getDeliveryDisplay = (item: T) => {
		// Structured field from upstream shopping MCP providers.
		if (item.shipping?.minDays && item.shipping?.maxDays) {
			return item.shipping.minDays === item.shipping.maxDays
				? `${item.shipping.minDays} days`
				: `${item.shipping.minDays}-${item.shipping.maxDays} days`;
		}
		if (item.shipping?.maxDays) return `≤${item.shipping.maxDays} days`;
		if (item.shipping?.minDays) return `${item.shipping.minDays}+ days`;
		return "—";
	};

	// Helper to get stock display
	const getStockDisplay = (item: T) => {
		// Structured field from upstream shopping MCP providers.
		if (item.stock?.status) {
			switch (item.stock.status) {
				case "in_stock":
					return <CheckCircle className="mx-auto h-4 w-4 text-success" />;
				case "limited":
					return <span className="text-warning">Limited Stock</span>;
				case "out_of_stock":
					return <span className="text-destructive">Out of Stock</span>;
				default:
					return <span className="text-muted-foreground">—</span>;
			}
		}
		return <span className="text-muted-foreground">—</span>;
	};

	// Helper to get savings display
	const getSavingsDisplay = (item: T) => {
		if (item.savings?.percentage) {
			return (
				<span className="font-medium text-destructive">
					-{Math.round(item.savings.percentage)}%
				</span>
			);
		}
		if (item.savings?.amount) {
			return (
				<span className="font-medium text-destructive">
					-{currency}
					{item.savings.amount.toFixed(0)}
				</span>
			);
		}
		return <span className="text-muted-foreground">—</span>;
	};

	return (
		<div className="overflow-x-auto">
			<table className="w-full border-collapse">
				<thead>
					<tr className="border-border border-b">
						<th className="p-3 text-left font-semibold text-sm">Item</th>
						<LayoutGroup id="compare-table-header">
							{items.map((item) => (
								<motion.th
									key={item.id}
									layout
									layoutId={`compare-header-${item.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
									className="p-3 text-center"
								>
									<div className="mx-auto mb-2 h-20 w-20 overflow-hidden rounded-lg bg-muted">
										{item.image && (
											<img
												src={item.image}
												alt={item.title}
												className="h-full w-full object-cover"
											/>
										)}
									</div>
									<p className="line-clamp-2 font-medium text-xs">
										{item.title}
									</p>
								</motion.th>
							))}
						</LayoutGroup>
					</tr>
				</thead>
				<LayoutGroup id="compare-table-body">
					<tbody>
						<tr className="border-border border-b">
							<td className="p-3 font-medium text-sm">Price</td>
							{items.map((item) => {
								const amount = item.price?.amount;
								const hasPrice = Number.isFinite(amount);
								const isBestPrice = hasPrice && amount === bestPrice;
								return (
									<motion.td
										key={item.id}
										layout
										layoutId={`compare-price-${item.id}`}
										transition={LAYOUT_SPRING_TRANSITION}
										className={cn(
											"p-3 text-center font-bold",
											isBestPrice && "text-success",
										)}
									>
										{hasPrice ? formatPrice(amount, currency, locale) : "—"}
										{isBestPrice && (
											<div className="mt-1 font-normal text-success/80 text-xs">
												Best Price
											</div>
										)}
									</motion.td>
								);
							})}
						</tr>
						<tr className="border-border border-b">
							<td className="p-3 font-medium text-sm">Savings</td>
							{items.map((item) => (
								<motion.td
									key={item.id}
									layout
									layoutId={`compare-savings-${item.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
									className="p-3 text-center text-sm"
								>
									{getSavingsDisplay(item)}
								</motion.td>
							))}
						</tr>
						<tr className="border-border border-b">
							<td className="p-3 font-medium text-sm">Seller</td>
							{items.map((item) => (
								<motion.td
									key={item.id}
									layout
									layoutId={`compare-seller-${item.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
									className="p-3 text-center text-sm"
								>
									{/* Prioritize best offer's merchant name over legacy seller field */}
									{item.offers?.[0]?.merchantName || item.seller?.name || "N/A"}
								</motion.td>
							))}
						</tr>
						<tr className="border-border border-b">
							<td className="p-3 font-medium text-sm">Rating</td>
							{items.map((item) => (
								<motion.td
									key={item.id}
									layout
									layoutId={`compare-rating-${item.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
									className="p-3 text-center text-sm"
								>
									{item.rating ? (
										<div className="flex items-center justify-center gap-1">
											<Star className="h-3 w-3 fill-caution text-caution" />
											{item.rating.value.toFixed(1)}
										</div>
									) : (
										"N/A"
									)}
								</motion.td>
							))}
						</tr>
						<tr className="border-border border-b">
							<td className="p-3 font-medium text-sm">Shipping</td>
							{items.map((item) => (
								<motion.td
									key={item.id}
									layout
									layoutId={`compare-shipping-${item.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
									className="p-3 text-center text-sm"
								>
									{getShippingDisplay(item)}
								</motion.td>
							))}
						</tr>
						<tr className="border-border border-b">
							<td className="p-3 font-medium text-sm">Delivery</td>
							{items.map((item) => (
								<motion.td
									key={item.id}
									layout
									layoutId={`compare-delivery-${item.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
									className="p-3 text-center text-sm"
								>
									{getDeliveryDisplay(item)}
								</motion.td>
							))}
						</tr>
						<tr className="border-border border-b">
							<td className="p-3 font-medium text-sm">Stock</td>
							{items.map((item) => (
								<motion.td
									key={item.id}
									layout
									layoutId={`compare-stock-${item.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
									className="p-3 text-center text-sm"
								>
									{getStockDisplay(item)}
								</motion.td>
							))}
						</tr>
						<tr className="border-border border-b">
							<td className="p-3 font-medium text-sm">Offers</td>
							{items.map((item) => (
								<motion.td
									key={item.id}
									layout
									layoutId={`compare-offers-${item.id}`}
									transition={LAYOUT_SPRING_TRANSITION}
									className="p-3 text-center text-sm"
								>
									{item.offerCount && item.offerCount > 0
										? `${item.offerCount} merchant${item.offerCount > 1 ? "s" : ""}`
										: "—"}
								</motion.td>
							))}
						</tr>
						{/* Features/Specs row - shows product specifications for comparison */}
						{items.some(
							(item) => item.features && item.features.length > 0,
						) && (
							<tr className="border-border border-b">
								<td className="p-3 align-top font-medium text-sm">Features</td>
								{items.map((item) => (
									<motion.td
										key={item.id}
										layout
										layoutId={`compare-features-${item.id}`}
										transition={LAYOUT_SPRING_TRANSITION}
										className="p-3 text-left text-xs"
									>
										{item.features && item.features.length > 0 ? (
											<div className="space-y-1">
												{item.features.slice(0, 5).map((feature) => (
													<div
														key={feature.label}
														className="flex items-start gap-1"
													>
														<span className="text-muted-foreground">
															{feature.label}:
														</span>
														<span className="font-medium">{feature.value}</span>
													</div>
												))}
												{item.features.length > 5 && (
													<span className="text-muted-foreground">
														+{item.features.length - 5} more
													</span>
												)}
											</div>
										) : (
											<span className="text-muted-foreground">—</span>
										)}
									</motion.td>
								))}
							</tr>
						)}
					</tbody>
				</LayoutGroup>
			</table>
		</div>
	);
}
