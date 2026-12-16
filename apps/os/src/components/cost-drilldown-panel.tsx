import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CostDrilldownOutput } from "@tedix/api-contract/contracts/org-usage";
import { BillingCard } from "@/components/billing-card";
import { CostLedgerTable } from "@/components/cost-ledger-table";
import { LoadError } from "@/components/kumo/alert";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { formatCount, formatUsdMicros } from "@/lib/format";
import { costDrilldownQueryOptions } from "@/lib/query-options/billing";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Period = "24h" | "7d" | "30d";
const PERIODS: { value: Period; label: string }[] = [
	{ value: "24h", label: "Last 24 hours" },
	{ value: "7d", label: "Last 7 days" },
	{ value: "30d", label: "Last 30 days" },
];

const DATA_QUALITY_LABELS: Record<
	CostDrilldownOutput["dataQuality"]["level"],
	string
> = {
	ok: "Good",
	warning: "Needs attention",
	critical: "Serious problems",
};

interface CostRow {
	key: string;
	label: string;
	totalCostUsd: number | null;
	knownSubtotalUsd: number;
	totalTokens: number;
}

const rowCost = (row: CostRow) => row.totalCostUsd ?? row.knownSubtotalUsd;
const usd = (value: number) => formatUsdMicros(Math.round(value * 1_000_000));

/** Highest cost first; rows with the same cost keep a stable label order. */
export function sortByCost<T extends CostRow>(rows: readonly T[]): T[] {
	return [...rows].sort(
		(a, b) => rowCost(b) - rowCost(a) || a.label.localeCompare(b.label),
	);
}

export function RankedTable({
	title,
	nameHeader,
	rows,
}: {
	title: string;
	nameHeader: string;
	rows: CostRow[];
}) {
	return (
		<Table scrollLabel={title}>
			<TableHeader>
				<TableRow>
					<TableHead>{nameHeader}</TableHead>
					<TableHead>Cost (USD)</TableHead>
					<TableHead>Tokens</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{rows.length === 0 ? (
					<TableRow>
						<TableCell colSpan={3} className="text-kumo-subtle">
							No model cost in this period
						</TableCell>
					</TableRow>
				) : (
					sortByCost(rows).map((row) => (
						<TableRow key={row.key}>
							<TableCell>{row.label}</TableCell>
							<TableCell>
								{usd(rowCost(row))}
								{row.totalCostUsd === null ? " (partial)" : ""}
							</TableCell>
							<TableCell>{formatCount(row.totalTokens)}</TableCell>
						</TableRow>
					))
				)}
			</TableBody>
		</Table>
	);
}

export function CostDrilldownPanel({
	ledgerOrganizationId,
}: {
	ledgerOrganizationId?: string;
} = {}) {
	const context = useOsOperationalContext();
	const organizationId = ledgerOrganizationId ?? context.data?.organization.id;
	const [period, setPeriod] = useState<Period>("7d");
	const query = useQuery({
		...costDrilldownQueryOptions(organizationId ?? "", period),
		enabled: ledgerOrganizationId === undefined && organizationId !== undefined,
	});
	const data = query.data;
	return (
		<BillingCard
			title="Where the money went"
			description={
				ledgerOrganizationId === undefined
					? "Model cost by tedi, source and model, and the newest calls."
					: undefined
			}
			bodyClassName="space-y-4"
			actions={
				<Select
					value={period}
					onValueChange={(value) => {
						if (value !== null) setPeriod(value as Period);
					}}
				>
					<SelectTrigger aria-label="Cost period">
						<SelectValue>
							{PERIODS.find((p) => p.value === period)?.label}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{PERIODS.map((p) => (
							<SelectItem key={p.value} value={p.value}>
								{p.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			}
		>
			{ledgerOrganizationId !== undefined ? null : query.isError ? (
				<LoadError
					title="Cost breakdown unavailable"
					error={query.error}
					onRetry={() => void query.refetch()}
				/>
			) : !data ? (
				<div
					className="grid gap-3"
					role="status"
					aria-busy="true"
					aria-label="Loading cost breakdown"
				>
					<Skeleton className="h-5 w-40" />
					<Skeleton className="h-32" />
					<Skeleton className="h-32" />
				</div>
			) : (
				<>
					<p>
						Total:{" "}
						<strong>
							{usd(
								data.totals.estimatedCostUsd ?? data.totals.knownSubtotalUsd,
							)}
						</strong>
						{data.totals.estimatedCostUsd === null
							? " (known part only; some calls have no price yet)"
							: ""}
					</p>
					<p>
						Data quality: {DATA_QUALITY_LABELS[data.dataQuality.level]}.{" "}
						{data.dataQuality.issueRowCount > 0
							? `${formatCount(data.dataQuality.issueRowCount)} of ${formatCount(data.dataQuality.rowCount)} rows have cost problems.`
							: "No cost problems found."}
					</p>
					<RankedTable
						title="Cost by tedi"
						nameHeader="Tedi"
						rows={data.byTedi.map((r) => ({
							...r,
							key: r.tediId,
							label: r.tediName,
						}))}
					/>
					<RankedTable
						title="Cost by source"
						nameHeader="Source"
						rows={data.bySource.map((r) => ({
							...r,
							key: `${r.source}:${r.sessionType}`,
							label: r.source,
						}))}
					/>
					<RankedTable
						title="Cost by model"
						nameHeader="Model"
						rows={data.byModel.map((r) => ({
							...r,
							key: `${r.model}:${r.provider}:${r.providerResource}:${r.deployment}`,
							label: r.model,
						}))}
					/>
				</>
			)}
			<CostLedgerTable organizationId={organizationId} period={period} />
		</BillingCard>
	);
}
