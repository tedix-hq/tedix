import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { SectionTitle } from "@/components/kumo/page";
import {
	Table,
	TableBody,
	TableCaption,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { formatCount, formatPercent, humanize } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";
import { tediNamesQueryOptions } from "@/lib/query-options/tedis";

const WINDOW_DAYS = 14;

const STATUS_VARIANT = {
	healthy: "success",
	thin: "warning",
	missing: "error",
} as const;

const STATUS_LABEL = {
	healthy: "good",
	thin: "could be better",
	missing: "weak",
} as const;

/** Plain names for the sources the score knows; others show as recorded. */
const SOURCE_LABEL: Record<string, string> = {
	afterTurn: "Chats",
	session: "Agent sessions",
	"skill-workflow": "Skill runs",
	"economic-payment": "Payments",
	"entity-extraction": "People and products found in text",
	heartbeat: "Regular check-ins",
	cron: "Schedules",
	"brain-reflection": "Looking back on past work",
	"source-backed": "Documents and web pages",
	"learning-feed": "Lessons from work",
	"written-rule": "Written rules",
	unknown: "Not recorded",
};

function ProducerQualityTable({
	tediId,
	tediName,
}: {
	tediId: string;
	tediName: string;
}) {
	const quality = useQuery({
		...osQuery.flywheelHealth.producerQuality.queryOptions({
			input: { tediId, windowDays: WINDOW_DAYS },
		}),
		staleTime: 60_000,
	});

	if (quality.isPending) {
		return (
			<div role="status" aria-label="Loading memory sources">
				<ListSkeleton rows={3} />
			</div>
		);
	}
	if (quality.isError) {
		return (
			<LoadError
				title="Memory sources are unavailable"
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
				No memory was written for {tediName} in the last {WINDOW_DAYS} days.
			</Text>
		);
	}
	return (
		<Table>
			<TableCaption>
				Where {tediName} learned facts in the last {WINDOW_DAYS} days, and how
				useful they were
			</TableCaption>
			<TableHeader>
				<TableRow>
					<TableHead>Learned from</TableHead>
					<TableHead>Score</TableHead>
					<TableHead>Facts learned</TableHead>
					<TableHead>Still kept</TableHead>
					<TableHead>Looked up</TableHead>
					<TableHead>Got feedback</TableHead>
					<TableHead>Used in decisions</TableHead>
					<TableHead>What to improve</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{producers.map((row) => (
					<TableRow key={row.producer}>
						<TableCell>
							{SOURCE_LABEL[row.producer] ?? humanize(row.producer)}
						</TableCell>
						<TableCell>
							<Badge variant={STATUS_VARIANT[row.status]}>
								{formatPercent(row.score)} · {STATUS_LABEL[row.status]}
							</Badge>
						</TableCell>
						<TableCell>{formatCount(row.factsLearned)}</TableCell>
						<TableCell>{formatPercent(row.rates.lifecycle)}</TableCell>
						<TableCell>{formatPercent(row.rates.retrieval)}</TableCell>
						<TableCell>{formatPercent(row.rates.feedback)}</TableCell>
						<TableCell>{formatPercent(row.rates.citation)}</TableCell>
						<TableCell>{row.gaps.join(". ") || "Nothing"}</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}

export function MemoryProducerQuality() {
	const roster = useQuery({ ...tediNamesQueryOptions(), staleTime: 60_000 });
	const tedi = roster.data?.data.find((tedi) => tedi.status === "active");
	return (
		<section className="grid gap-3">
			<SectionTitle>Where memory comes from</SectionTitle>
			{roster.isPending && (
				<div role="status" aria-label="Loading tedi list">
					<ListSkeleton rows={3} />
				</div>
			)}
			{roster.isError && (
				<LoadError
					title="Tedi list is unavailable"
					error={roster.error}
					onRetry={() => void roster.refetch()}
					retrying={roster.isFetching}
				/>
			)}
			{roster.isSuccess &&
				(tedi ? (
					<ProducerQualityTable
						tediId={tedi.id}
						tediName={tedi.displayName ?? tedi.name}
					/>
				) : (
					<Text tone="secondary">No active tedi to score yet.</Text>
				))}
		</section>
	);
}
