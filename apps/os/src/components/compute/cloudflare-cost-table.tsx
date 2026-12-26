import type { CloudflareUsage } from "@tedix/api-contract/schemas/billing-agent-usage";
import { DataTable } from "@/components/kumo/data-table";
import { PageSection, SectionTitle } from "@/components/kumo/page";
import { ListLayout } from "@/components/kumo/page-shell";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import { ListEmpty } from "@/components/list-state";
import { formatCount, formatPercent, formatUsdMicros } from "@/lib/format";
import { groupBy } from "./data";

export function CloudflareCostTable({ usage }: { usage: CloudflareUsage }) {
	const products = Array.from(
		groupBy(usage.rows, (row) => row.service),
		([name, rows]) => ({
			name,
			costMicros: rows.reduce((sum, row) => sum + row.costMicros, 0),
		}),
	).sort((a, b) => b.costMicros - a.costMicros || a.name.localeCompare(b.name));
	const billedMicros = products.reduce((sum, row) => sum + row.costMicros, 0);
	const ai = usage.workersAi;
	const variance =
		ai?.expectedCredits == null || ai.expectedCredits === 0
			? null
			: Math.abs(ai.chargedCredits - ai.expectedCredits) / ai.expectedCredits;
	const outOfRange =
		(variance !== null && variance > 0.1) ||
		(ai?.expectedCredits === 0 && ai.chargedCredits > 0);
	return (
		<PageSection aria-label="Cloudflare billed usage">
			<SectionTitle>Cloudflare billed usage</SectionTitle>
			{usage.refreshFailed && (
				<p className="type-tedix-body text-kumo-warning">
					Cloudflare cost is unavailable right now.
				</p>
			)}
			{!!usage.incompleteDays?.length && (
				<p className="type-tedix-body text-kumo-subtle">
					Cloudflare billing pending for {usage.incompleteDays.join(", ")}{" "}
					(UTC).
				</p>
			)}
			<ListLayout
				isEmpty={products.length === 0}
				empty={
					<ListEmpty
						title="No daily Cloudflare billing data in this period"
						description="Choose a different usage period."
					/>
				}
			>
				<DataTable
					data={products}
					rowKey="name"
					scrollLabel="Cloudflare products"
					tableClassName="tabular-nums"
					columns={[
						{ header: "Product", accessor: "name" },
						{
							header: "Billed cost",
							align: "right",
							accessor: (row) => formatUsdMicros(row.costMicros),
						},
					]}
					footer={
						<TableRow>
							<TableHead scope="row">
								{usage.incompleteDays?.length
									? "Total for available days"
									: "Cloudflare total"}
							</TableHead>
							<TableCell className="text-right font-semibold">
								{formatUsdMicros(billedMicros)}
							</TableCell>
						</TableRow>
					}
				/>
			</ListLayout>
			{ai ? (
				<p className="type-tedix-body">
					Workers AI ·{" "}
					{ai.neurons === null
						? "Neuron count unavailable"
						: `${formatCount(ai.neurons)} neurons`}{" "}
					· {formatUsdMicros(ai.billedMicros)} billed ·{" "}
					{formatCount(ai.chargedCredits)} Tedix credits charged
					{ai.expectedCredits !== null &&
						` · ${formatCount(ai.expectedCredits)} estimated credits at standard AI pricing`}
					{outOfRange && (
						<strong className="block text-kumo-warning">
							{variance === null
								? "Credits were charged against a zero bill."
								: `Difference exceeds 10% (${formatPercent(variance)}).`}
						</strong>
					)}
				</p>
			) : (
				products.length > 0 && (
					<p className="type-tedix-body text-kumo-subtle">
						The Workers AI cost check is unavailable for this period.
					</p>
				)
			)}
		</PageSection>
	);
}
