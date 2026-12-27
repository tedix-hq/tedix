import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Empty } from "@/components/kumo/empty";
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
import { chatProviderName } from "@/lib/model-selection";
import { costLedgerQueryOptions } from "@/lib/query-options/billing";
import { absoluteTime, relativeTime } from "@/lib/time";

type Period = "24h" | "7d" | "30d";

const usd = (value: number) => formatUsdMicros(Math.round(value * 1_000_000));

const SOURCE_KINDS: Record<string, string> = {
	voice: "Voice",
	"voice-stt": "Speech to text",
	"voice-tts": "Text to speech",
	runner: "Agent",
};

function sourceKind(kind: string) {
	const known = SOURCE_KINDS[kind];
	if (known) return known;
	const words = kind.replace(/[-_]+/g, " ").trim();
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The vendor name of a provider id such as `key/aws-bedrock-europe`. */
function providerName(providerId: string) {
	const [prefix, rest = ""] = providerId.split(/\/(.*)/s);
	const name = prefix === "key" || prefix === "gateway" ? rest : providerId;
	const parts = name.split("-");
	for (let end = parts.length; end > 0; end--) {
		const vendor = parts.slice(0, end).join("-");
		const label = chatProviderName(vendor);
		if (label !== vendor) return prefix === "key" ? `${label} key` : label;
	}
	return prefix === "key" ? `${name} key` : name;
}

/** A readable name for a call's source, such as `key/azure-openai:voice`. */
export function costSourceLabel(source: string) {
	const [origin = "", kind] = source.split(/:(.*)/s);
	const name =
		origin === "ai-gateway-log"
			? "AI Gateway"
			: origin.includes("/")
				? providerName(origin)
				: sourceKind(origin);
	return kind ? `${name} · ${sourceKind(kind)}` : name;
}

export function CostSourceCell({ source }: { source: string }) {
	return <TableCell title={source}>{costSourceLabel(source)}</TableCell>;
}

function isTimeout(error: unknown): boolean {
	const record = error as { code?: unknown; message?: unknown } | null;
	return (
		record?.code === "TIMEOUT" ||
		(typeof record?.message === "string" && /timed? ?out/i.test(record.message))
	);
}

/** The newest itemised calls for the period, newest first as the API returns them. */
export function CostLedgerTable({
	organizationId,
	period,
}: {
	organizationId: string | undefined;
	period: Period;
}) {
	const query = useQuery({
		...costLedgerQueryOptions(organizationId ?? "", period),
		enabled: organizationId !== undefined,
	});
	const data = query.data;
	// A retry without cached rows goes back to pending until the read finishes.
	const retryingFailedLoad = query.isPending && query.errorUpdateCount > 0;
	return (
		<section aria-label="Recent calls" className="space-y-2">
			<h3 className="font-semibold">Recent calls</h3>
			{query.isError || retryingFailedLoad ? (
				<LoadError
					title="Recent calls unavailable"
					help={
						isTimeout(query.error)
							? "Listing calls took too long. Try a shorter period."
							: undefined
					}
					error={query.error}
					retrying={query.isFetching}
					onRetry={() => void query.refetch()}
				/>
			) : !data ? (
				<div
					className="grid gap-2"
					role="status"
					aria-busy="true"
					aria-label="Loading recent calls"
				>
					<Skeleton className="h-8" />
					<Skeleton className="h-8" />
					<Skeleton className="h-8" />
				</div>
			) : data.rows.length === 0 ? (
				<Empty appearance="inline" title="No calls in this period." />
			) : (
				<>
					<Table scrollLabel="Recent calls" className="tabular-nums">
						<TableHeader>
							<TableRow>
								<TableHead>When</TableHead>
								<TableHead>Tedi</TableHead>
								<TableHead>Source</TableHead>
								<TableHead>Model</TableHead>
								<TableHead className="text-right">Cost (USD)</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{data.rows.map((row) => {
								// snapshotAt is when the call happened, and the period and order
								// use it. createdAt is when the row was stored, in SQLite's
								// zoneless format, so browsers misread it as local time.
								const at = row.snapshotAt;
								return (
									<TableRow key={row.id}>
										<TableCell title={absoluteTime(at)}>
											{relativeTime(at)}
										</TableCell>
										<TableCell>
											{row.sessionType === "unattributed" ? (
												<Badge
													variant="warning"
													title="This call is not linked to a tedi session"
												>
													Unattributed
												</Badge>
											) : (
												row.tediName
											)}
										</TableCell>
										<CostSourceCell source={row.source} />
										<TableCell>{row.model}</TableCell>
										<TableCell className="text-right">
											{row.estimatedCostUsd === null
												? "No price yet"
												: usd(row.estimatedCostUsd)}
										</TableCell>
									</TableRow>
								);
							})}
						</TableBody>
					</Table>
					{data.pagination.hasMore ? (
						<p className="text-kumo-subtle">
							Showing the newest {formatCount(data.pagination.returnedRows)} of{" "}
							{formatCount(data.pagination.totalRows)} calls.
						</p>
					) : null}
				</>
			)}
		</section>
	);
}
