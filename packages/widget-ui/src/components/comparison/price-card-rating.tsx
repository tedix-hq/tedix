import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { Star } from "lucide-react";
import { cn } from "../../lib/utils";
import { Badge } from "../badge";

function getRatingDescriptor(rating: number): string {
	if (rating >= 9.0) return "Exceptional";
	if (rating >= 8.5) return "Excellent";
	if (rating >= 8.0) return "Very Good";
	if (rating >= 7.0) return "Good";
	if (rating >= 6.0) return "Pleasant";
	return "Review Score";
}

function getRatingBadgeColor(rating: number): string {
	if (rating >= 9.0) return "bg-info text-info-foreground";
	if (rating >= 8.0) return "bg-info/90 text-info-foreground";
	if (rating >= 7.0) return "bg-info/80 text-info-foreground";
	return "bg-info/70 text-info-foreground";
}

export function PriceCardRating({
	rating: { value, count },
	style,
	compact,
}: {
	rating: NonNullable<LayoutItem["rating"]>;
	style: "star" | "badge";
	compact: boolean;
}) {
	return (
		<div className="flex items-center gap-2">
			{style === "badge" ? (
				<>
					<Badge
						variant="default"
						className={cn(
							"rounded-t-md rounded-br-md font-bold hover:bg-opacity-100",
							compact ? "px-1 py-0 text-[11px]" : "px-1.5 py-0.5 text-sm",
							getRatingBadgeColor(value),
						)}
					>
						{value.toFixed(1)}
					</Badge>
					{!compact && (
						<div className="flex flex-col">
							<span className="font-medium text-sm">
								{getRatingDescriptor(value)}
							</span>
							{count && (
								<span className="text-muted-foreground text-xs">
									{count.toLocaleString()} reviews
								</span>
							)}
						</div>
					)}
				</>
			) : (
				<>
					<Badge
						variant="rating"
						size="sm"
						className={cn(
							"font-bold",
							compact ? "px-1 py-0 text-[11px]" : "px-1.5",
						)}
					>
						<span className={compact ? "mr-0.5" : "mr-1"}>
							{value.toFixed(1)}
						</span>
						<Star
							className={
								compact ? "h-2.5 w-2.5 fill-current" : "h-3 w-3 fill-current"
							}
						/>
					</Badge>
					{!compact && count && (
						<span className="text-muted-foreground text-xs">
							({count.toLocaleString()})
						</span>
					)}
				</>
			)}
		</div>
	);
}
