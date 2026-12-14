import { Search } from "lucide-react";
import * as React from "react";
import { LayoutEmpty } from "../../components/layout-primitives/layout-empty";
import { LayoutError } from "../../components/layout-primitives/layout-error";
import { cn } from "../../lib/utils";

/** Loading state - always show carousel-style skeleton for visual consistency */
export function ComparisonLoadingState({ className }: { className?: string }) {
	return (
		<div className={cn("bg-background", className)}>
			{/* Compact header skeleton */}
			<div className="flex items-center justify-between px-4 py-3">
				<div className="flex items-center gap-2">
					<div className="h-5 w-32 animate-pulse rounded bg-muted" />
					<div className="h-4 w-16 animate-pulse rounded bg-muted" />
				</div>
				<div className="h-8 w-8 animate-pulse rounded bg-muted" />
			</div>
			{/* Carousel skeleton - horizontal single row */}
			<div className="flex gap-4 overflow-hidden px-4 pt-2">
				{[0, 1, 2, 3].map((i) => (
					<div
						key={i}
						className={cn(
							"flex-shrink-0 overflow-hidden rounded-lg border bg-card",
							"w-[45%] sm:w-[30%] lg:w-[23%]",
							i >= 2 && "hidden sm:block",
							i >= 3 && "hidden lg:block",
						)}
					>
						<div className="aspect-[4/3] animate-pulse bg-muted" />
						<div className="space-y-2 p-3">
							<div className="h-4 w-3/4 animate-pulse rounded bg-muted" />
							<div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
							<div className="h-5 w-1/3 animate-pulse rounded bg-muted" />
						</div>
					</div>
				))}
			</div>
		</div>
	);
}

interface ComparisonErrorStateProps {
	error: React.ReactNode;
	errorMessage?: string;
	errorTitle?: string;
	onRetry?: () => void;
	className?: string;
}

export function ComparisonErrorState({
	error,
	errorMessage,
	errorTitle,
	onRetry,
	className,
}: ComparisonErrorStateProps) {
	return (
		<LayoutError
			error={errorMessage ?? error}
			title={errorTitle}
			onRetry={onRetry}
			className={className}
		/>
	);
}

interface ComparisonEmptyStateProps {
	emptyTitle?: string;
	emptyMessage?: string;
	className?: string;
}

export function ComparisonEmptyState({
	emptyTitle,
	emptyMessage,
	className,
}: ComparisonEmptyStateProps) {
	return (
		<LayoutEmpty
			icon={Search}
			title={emptyTitle || "No results found"}
			description={
				emptyMessage || "Try adjusting your search or filter criteria"
			}
			className={className}
		/>
	);
}
