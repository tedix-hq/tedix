import { formatMoney } from "@/components/admin-payments-format";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Empty, EmptyDescription } from "@/components/kumo/empty";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";

export function ToolSpendBreakdown({
	rows,
	topTool,
}: {
	rows: Array<{
		appSlug: string;
		toolId: string;
		currency: string | null;
		network: string;
		settledCount: number;
		totalAmount: number;
	}>;
	topTool: {
		appSlug: string;
		toolId: string;
		totalAmount: number;
		currency: string | null;
		settledCount: number;
	} | null;
}) {
	return (
		<Card>
			<CardHeader>
				<CardTitle>Tool spend</CardTitle>
				<CardDescription>Money spent, grouped by paid tool.</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				{topTool ? (
					<Surface className="p-3">
						<Text role="label" tone="secondary">
							Top paid tool
						</Text>
						<Text
							weight="medium"
							truncate
							className="mt-1"
							title={topTool.toolId}
						>
							{topTool.toolId}
						</Text>
						<Text tone="secondary" className="mt-1">
							{formatMoney(topTool.totalAmount, topTool.currency)} across{" "}
							{topTool.settledCount} calls
						</Text>
					</Surface>
				) : null}

				<div className="space-y-3">
					{rows.length === 0 ? (
						<Empty appearance="inline">
							<EmptyDescription>
								No settled spend in this window.
							</EmptyDescription>
						</Empty>
					) : (
						rows.map((row) => (
							<div
								key={`${row.appSlug}:${row.toolId}:${row.network}`}
								className="space-y-1 border-b pb-3 last:border-b-0 last:pb-0"
							>
								<div className="flex items-center justify-between gap-3">
									<div className="min-w-0">
										<Text weight="medium" truncate title={row.toolId}>
											{row.toolId}
										</Text>
										<Text role="label" tone="secondary">
											{row.appSlug} · {row.network}
										</Text>
									</div>
									<div className="text-right">
										<Text weight="medium">
											{formatMoney(row.totalAmount, row.currency)}
										</Text>
										<Text role="label" tone="secondary">
											{row.settledCount} calls
										</Text>
									</div>
								</div>
							</div>
						))
					)}
				</div>
			</CardContent>
		</Card>
	);
}
