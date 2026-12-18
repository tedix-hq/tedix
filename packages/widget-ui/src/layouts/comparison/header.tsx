import { Maximize2, Minimize2, Search } from "lucide-react";
import { Button } from "../../components/button";

interface ComparisonHeaderProps {
	totalResultsCount: number;
	batchMode: boolean;
	batchContext?: string;
	query?: string;
	onRefineSearch?: (query: string) => void;
	isRefining: boolean;
	allowFullscreen: boolean;
	isInFullscreen: boolean;
	onFullscreenToggle: () => void;
}

/** Compact header - single row with result count, refine search and fullscreen toggle */
export function ComparisonHeader({
	totalResultsCount,
	batchMode,
	batchContext,
	query,
	onRefineSearch,
	isRefining,
	allowFullscreen,
	isInFullscreen,
	onFullscreenToggle,
}: ComparisonHeaderProps) {
	return (
		<div className="flex items-center justify-between gap-2 px-4 py-3">
			{/* Left: Brand name or result count */}
			<div className="flex min-w-0 flex-1 flex-col gap-0.5">
				<div className="flex items-center gap-2">
					<span className="font-medium text-foreground text-sm">
						{totalResultsCount} result
						{totalResultsCount !== 1 ? "s" : ""}
					</span>
				</div>
				{batchMode && batchContext && (
					<span className="truncate text-muted-foreground text-xs">
						{batchContext}
					</span>
				)}
			</div>

			{/* Center: Inline search refinement */}
			{onRefineSearch && (
				<form
					className="flex flex-1 items-center gap-1.5"
					onSubmit={(e) => {
						e.preventDefault();
						const input = e.currentTarget.querySelector("input");
						if (input?.value.trim()) {
							onRefineSearch(input.value.trim());
						}
					}}
				>
					<input
						type="text"
						defaultValue={query ?? ""}
						placeholder="Refine search…"
						aria-label="Refine search"
						className="min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 py-1 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
						disabled={isRefining}
					/>
					<Button
						type="submit"
						size="sm"
						disabled={isRefining}
						aria-label={isRefining ? "Searching" : "Search"}
						className="shrink-0 gap-1"
					>
						{isRefining ? (
							<span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
						) : (
							<Search className="h-3.5 w-3.5" />
						)}
					</Button>
				</form>
			)}

			{/* Right: Fullscreen toggle */}
			<div className="flex shrink-0 items-center gap-2">
				{allowFullscreen && (
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={onFullscreenToggle}
						aria-label={isInFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
					>
						{isInFullscreen ? (
							<Minimize2 className="h-4 w-4" />
						) : (
							<Maximize2 className="h-4 w-4" />
						)}
					</Button>
				)}
			</div>
		</div>
	);
}
