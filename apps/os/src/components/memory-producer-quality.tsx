import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { formatCount, formatRatioPercent, humanize } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { useActiveTedis } from "@/lib/use-tedi-names";

const WINDOW_DAYS = 14;

const STATUS_VARIANT = {
	healthy: "success",
	thin: "warning",
	missing: "error",
} as const;

function ProducerQualityTable({ tediId }: { tediId: string }) {
	const quality = useQuery({
		...osQuery.flywheelHealth.producerQuality.queryOptions({
			input: { tediId, windowDays: WINDOW_DAYS },
		}),
		staleTime: 60_000,
	});

	if (quality.isPending) {
		return (
			<div role="status" aria-label="Loading producer quality">
				<ListSkeleton rows={3} />
			</div>
		);
	}
	if (quality.isError) {
		return (
			<LoadError
				title="Producer quality is unavailable"
				error={quality.error}
				onRetry={() => void quality.refetch()}
				retrying={quality.isFetching}
			/>
		);
	}
	const { producers } = quality.data;
	if (producers.length === 0) {
		return (
			<Text tone="secondary">
				No memory was written in the last {WINDOW_DAYS} days.
			</Text>
		);
	}
	return (
		<Table>
			<TableHeader>
				<TableRow>
					<TableHead>Producer</TableHead>
					<TableHead>Score</TableHead>
					<TableHead>Facts learned</TableHead>
					<TableHead>Kept</TableHead>
					<TableHead>Retrieved</TableHead>
					<TableHead>Feedback</TableHead>
					<TableHead>Cited</TableHead>
					<TableHead>Gaps</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{producers.map((row) => (
					<TableRow key={row.producer}>
						<TableCell>{humanize(row.producer)}</TableCell>
						<TableCell>
							<Badge variant={STATUS_VARIANT[row.status]}>
								{formatRatioPercent(row.score)} · {row.status}
							</Badge>
						</TableCell>
						<TableCell>{formatCount(row.factsLearned)}</TableCell>
						<TableCell>{formatRatioPercent(row.rates.lifecycle)}</TableCell>
						<TableCell>{formatRatioPercent(row.rates.retrieval)}</TableCell>
						<TableCell>{formatRatioPercent(row.rates.feedback)}</TableCell>
						<TableCell>{formatRatioPercent(row.rates.citation)}</TableCell>
						<TableCell>{row.gaps.join(", ") || "None"}</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}

export function MemoryProducerQuality() {
	const tedis = useActiveTedis();
	const tediId = tedis[0]?.id;
	return (
		<section className="grid gap-2">
			<Text as="h2" weight="medium" className="m-0">
				What writes into memory
			</Text>
			{tediId ? (
				<ProducerQualityTable tediId={tediId} />
			) : (
				<Text tone="secondary">No active tedi to score yet.</Text>
			)}
		</section>
	);
}
