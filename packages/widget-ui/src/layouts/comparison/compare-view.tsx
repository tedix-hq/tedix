import { Sparkles } from "lucide-react";
import type * as React from "react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { Button } from "../../components/button";
import { DefaultCompareTable } from "./default-compare-table";
import type { ResolvedComparisonStrings } from "./strings";

interface ComparisonCompareViewProps<T extends LayoutItem> {
	items: T[];
	strings: ResolvedComparisonStrings;
	currency: string;
	locale: string;
	renderCompareTable?: (items: T[]) => React.ReactNode;
	onRequestAIComparison?: (items: T[]) => void;
	onBackToResults: () => void;
}

/** Compare table with its header, back action and AI comparison CTA */
export function ComparisonCompareView<T extends LayoutItem>({
	items,
	strings,
	currency,
	locale,
	renderCompareTable,
	onRequestAIComparison,
	onBackToResults,
}: ComparisonCompareViewProps<T>) {
	return (
		<>
			<div className="mb-4 flex items-center justify-between">
				<h2 className="font-bold text-xl">
					{strings.comparingItems.replace("{count}", String(items.length))}
				</h2>
				<Button variant="outline" size="sm" onClick={onBackToResults}>
					{strings.backToResults}
				</Button>
			</div>

			{renderCompareTable ? (
				renderCompareTable(items)
			) : (
				<DefaultCompareTable
					items={items}
					currency={currency}
					locale={locale}
					noItemsSelectedText={strings.noItemsSelected}
				/>
			)}

			{/* AI Comparison CTA - triggers AI host analysis */}
			{onRequestAIComparison && items.length > 0 && (
				<div className="mt-6 flex justify-center border-border border-t pt-6">
					<Button
						size="lg"
						onClick={() => onRequestAIComparison(items)}
						className="gap-2"
					>
						<Sparkles className="h-4 w-4" />
						{strings.askAIToCompare}
					</Button>
				</div>
			)}
		</>
	);
}
