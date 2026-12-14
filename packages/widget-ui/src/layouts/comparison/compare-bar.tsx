import { Button } from "../../components/button";
import type { ResolvedComparisonStrings } from "./strings";

interface CompareBarProps {
	className: string;
	count: number;
	strings: ResolvedComparisonStrings;
	onCompare: () => void;
	onClear: () => void;
}

/** Selection bar shown above results (inline) or floating (fullscreen) */
export function CompareBar({
	className,
	count,
	strings,
	onCompare,
	onClear,
}: CompareBarProps) {
	return (
		<div className={className}>
			<div className="mx-auto flex max-w-7xl items-center justify-between">
				<p className="font-medium text-sm">
					{strings.selectedForComparison.replace("{count}", String(count))}
				</p>
				<div className="flex gap-2">
					<Button size="sm" onClick={onCompare}>
						{strings.compareNow}
					</Button>
					<Button variant="outline" size="sm" onClick={onClear}>
						{strings.clear}
					</Button>
				</div>
			</div>
		</div>
	);
}
