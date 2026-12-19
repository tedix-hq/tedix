"use client";

import type { Vertical } from "@tedix/api-contract/schemas/app-capabilities";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { Check, CheckCircle, Image as ImageIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "../../lib/utils";
import { Button } from "../button";
import { Skeleton } from "../skeleton";
import { PriceCardFeatureRows } from "./price-card-feature-rows";
import { PriceCardPricing, SavingsBadge } from "./price-card-pricing";
import { PriceCardRating } from "./price-card-rating";

export interface PriceCardProps<T extends LayoutItem = LayoutItem> {
	/** Product/result data */
	result?: T;

	/** Vertical context for rendering (travel, ecommerce, automotive, etc.) */
	vertical?: Vertical;

	/** Whether this is the best price among all results */
	isBestPrice?: boolean;

	/** Currency code (default: EUR) */
	currency?: string;

	/** Price prefix text (e.g., "From") */
	pricePrefix?: string;

	/** Price unit text (e.g., "/ night", "/ month") */
	priceUnit?: string;

	/** Show "Includes taxes and fees" note */
	showTaxNote?: boolean;

	/** Rating display style */
	ratingStyle?: "star" | "badge";

	/**
	 * Compact mode for inline carousel view (Apps SDK guideline: "3 lines max metadata")
	 * Hides: subtitle, seller, features, shipping, offer count
	 * Shows: image, title (truncated), rating (simplified), price, CTA
	 */
	compact?: boolean;

	/** Custom CTA button text (default: "View Offer") */
	ctaText?: string;

	/** Whether this item is selected for comparison */
	isSelected?: boolean;

	/** Callback when item is selected/deselected for comparison */
	onSelect?: () => void;

	/** Callback when card body is clicked (opens detail view) */
	onItemClick?: () => void;

	/** Callback when external link button is clicked */
	onExternalClick?: () => void;

	/** Loading state - renders skeleton when true */
	loading?: boolean;

	/** Custom className for container */
	className?: string;
}

/** Displays a comparison result and opens its details or toggles selection. */
export function PriceCard<T extends LayoutItem = LayoutItem>({
	result,
	isBestPrice,
	currency = "EUR",
	pricePrefix,
	priceUnit,
	showTaxNote = false,
	ratingStyle = "star",
	compact = false,
	isSelected = false,
	onSelect,
	onItemClick,
	loading = false,
	className,
}: PriceCardProps<T>) {
	if (loading || !result) {
		return (
			<div
				className={cn(
					"overflow-hidden rounded-2xl border border-border bg-card",
					className,
				)}
			>
				<Skeleton className="aspect-[4/3]" />
				<div className="space-y-3 p-4">
					<div className="space-y-2">
						<Skeleton className="h-5 w-3/4" />
						<Skeleton className="h-4 w-1/2" />
					</div>
					<Skeleton className="h-4 w-20" />
					<Skeleton className="h-4 w-32" />
					<div className="flex items-baseline justify-between">
						<Skeleton className="h-8 w-24" />
					</div>
					<div className="flex gap-2 pt-2">
						<Skeleton className="h-10 flex-1 rounded-lg" />
						<Skeleton className="h-10 w-10 rounded-lg" />
					</div>
				</div>
			</div>
		);
	}

	const isClickable = Boolean(onItemClick);
	const isSelectable = Boolean(onSelect);
	const offersCount = result.offerCount ?? result.offers?.length ?? 0;
	const detailsLabel = offersCount
		? offersCount === 1
			? "Show offer"
			: `Show ${offersCount} offers`
		: compact
			? "Details"
			: "View Details";

	// Stop propagation to avoid selecting the FullscreenGallery item.
	const handleCardClick = (e: React.MouseEvent) => {
		e.stopPropagation();
		if (onItemClick) {
			onItemClick();
		} else if (onSelect) {
			onSelect();
		}
	};

	// Enter opens details; Space toggles comparison selection.
	const handleKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === "Enter") {
			e.preventDefault();
			onItemClick?.();
		}
		if (e.key === " ") {
			e.preventDefault();
			onSelect?.();
		}
	};

	const handleSelectClick = (e: React.MouseEvent) => {
		e.stopPropagation();
		onSelect?.();
	};

	const handleSelectKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === "Enter" || e.key === " ") {
			e.stopPropagation();
			e.preventDefault();
			onSelect?.();
		}
	};

	return (
		<div
			className={cn(
				"group relative flex h-full flex-col overflow-hidden rounded-2xl border border-border bg-card transition-all hover:shadow-lg",
				isSelected && "ring-2 ring-primary",
				isClickable && "cursor-pointer hover:border-primary/50",
				className,
			)}
			onClick={handleCardClick}
			onKeyDown={isClickable ? handleKeyDown : undefined}
			role={isClickable ? "button" : undefined}
			tabIndex={isClickable ? 0 : undefined}
		>
			<div
				className={cn(
					"relative overflow-hidden bg-muted",
					compact ? "aspect-[3/2]" : "aspect-[4/3]",
				)}
			>
				{isSelectable && (
					<button
						type="button"
						onClick={handleSelectClick}
						onKeyDown={handleSelectKeyDown}
						className={cn(
							"absolute top-2 right-2 z-10 flex h-6 w-6 items-center justify-center rounded-md border-2 transition-all",
							"focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2",
							isSelected
								? "border-primary bg-primary text-primary-foreground"
								: "border-border/70 bg-background/50 text-transparent hover:border-border hover:bg-background/70",
						)}
						aria-label={
							isSelected ? "Deselect item" : "Select item for comparison"
						}
						aria-pressed={isSelected}
					>
						<Check className="h-4 w-4" strokeWidth={3} />
					</button>
				)}

				<SavingsBadge savings={result.savings} currency={currency} />

				{result.image ? (
					<img
						src={result.image}
						alt={result.title}
						className="h-full w-full object-cover"
					/>
				) : (
					<div className="flex h-full w-full items-center justify-center">
						<ImageIcon className="h-12 w-12 text-muted-foreground/40" />
					</div>
				)}
			</div>

			<div className={cn("flex flex-1 flex-col", compact ? "p-3.5" : "p-4")}>
				<div className={compact ? "space-y-2" : "space-y-3"}>
					<div>
						<h3
							className={cn(
								"font-semibold",
								compact
									? "line-clamp-2 text-sm leading-snug"
									: "mb-1 text-base",
							)}
						>
							{result.title}
						</h3>
						{!compact && result.subtitle && (
							<p className="text-muted-foreground text-sm">{result.subtitle}</p>
						)}
						{!compact && result.seller && (
							<div className="mt-1 flex items-center gap-1.5 text-muted-foreground text-xs">
								{result.seller.avatar && (
									<img
										src={result.seller.avatar}
										alt=""
										className="size-4 rounded object-contain"
									/>
								)}
								<span>{result.seller.name}</span>
								{result.seller.verified && (
									<CheckCircle className="inline h-3 w-3 text-primary" />
								)}
							</div>
						)}
					</div>

					{result.rating && (
						<PriceCardRating
							rating={result.rating}
							style={ratingStyle}
							compact={compact}
						/>
					)}

					{!compact && (
						<PriceCardFeatureRows result={result} currency={currency} />
					)}
				</div>

				<div
					className={cn(
						"mt-auto",
						compact ? "space-y-2 pt-2.5" : "space-y-3 pt-3",
					)}
				>
					<PriceCardPricing
						price={result.price}
						priceTrend={result.metadata?.priceTrend}
						currency={currency}
						pricePrefix={pricePrefix}
						priceUnit={priceUnit}
						showTaxNote={showTaxNote}
						isBestPrice={isBestPrice}
						compact={compact}
					/>

					<div className={cn("flex gap-2", compact ? "pt-1" : "pt-2")}>
						<Button
							variant="outline"
							size={compact ? "sm" : "default"}
							className="flex-1"
							onClick={(e) => {
								e.stopPropagation();
								onItemClick?.();
							}}
						>
							{detailsLabel}
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
}
