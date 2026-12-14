import { Bell } from "lucide-react";
import type * as React from "react";
import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { Button } from "../../components/button";
import { Input } from "../../components/input";
import { formatPrice } from "../../lib/price-utils";

interface ComparisonAlertViewProps<T extends LayoutItem> {
	item: T;
	currency: string;
	locale: string;
	renderPriceAlert?: (item: T) => React.ReactNode;
	targetPrice: string;
	onTargetPriceChange: (value: string) => void;
	onSetAlert: () => void;
	onCancel: () => void;
}

/** Price alert form for a single item */
export function ComparisonAlertView<T extends LayoutItem>({
	item,
	currency,
	locale,
	renderPriceAlert,
	targetPrice,
	onTargetPriceChange,
	onSetAlert,
	onCancel,
}: ComparisonAlertViewProps<T>) {
	return (
		<div className="space-y-4 rounded-xl border border-border bg-card p-6">
			<div className="flex items-center gap-3">
				<div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
					<Bell className="h-6 w-6 text-primary" />
				</div>
				<div>
					<h3 className="font-semibold text-lg">Set Price Alert</h3>
					<p className="text-muted-foreground text-sm">
						Get notified when price drops
					</p>
				</div>
			</div>

			<div className="rounded-lg bg-muted p-3">
				<p className="font-medium text-sm">{item.title}</p>
				<p className="mt-1 text-muted-foreground text-xs">
					Current: {formatPrice(item.price?.amount, currency, locale)}
				</p>
			</div>

			{renderPriceAlert ? (
				renderPriceAlert(item)
			) : (
				<>
					<div>
						<label className="mb-2 block font-medium text-sm">
							Target Price
						</label>
						<Input
							type="number"
							value={targetPrice}
							onChange={(e) => onTargetPriceChange(e.target.value)}
							placeholder="Enter target price"
						/>
					</div>

					<div className="flex gap-2">
						<Button block onClick={onSetAlert} disabled={!targetPrice}>
							Set Alert
						</Button>
						<Button variant="outline" onClick={onCancel}>
							Cancel
						</Button>
					</div>
				</>
			)}
		</div>
	);
}
