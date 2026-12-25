import { useQuery } from "@tanstack/react-query";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { useEffect, useState } from "react";
import { RunStatusChip } from "@/components/chat-cards";
import { ChatMarkdown } from "@/components/chat-markdown";
import { DetailUnavailable } from "@/components/detail-unavailable";
import { HomeExecutionDetailView } from "@/components/home-execution-detail";
import { runBranch, safeText } from "@/components/home-execution-detail-data";
import {
	executionTitle,
	HomeExecutionFrame,
	UNNAMED_TEDI,
} from "@/components/home-execution-frame";
import { Link } from "@/components/kumo/link";
import { Page, PageBack, PageSection } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import {
	homeChildRunEvidenceQueryOptions,
	homeRunQueryOptions,
	homeRunTraceQueryOptions,
} from "@/lib/query-options/home";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";
import { useTediNames } from "@/lib/use-tedi-names";

export function HomeExecutionDetailPage({
	runId,
	branchId,
	embedded = false,
}: {
	runId: string;
	branchId?: string;
	embedded?: boolean;
}) {
	// Branch ids are not always URL-safe UUIDs, so selection lives here; the URL
	// only seeds it.
	const [selectedBranchId, setSelectedBranchId] = useState(branchId);
	useEffect(() => setSelectedBranchId(branchId), [branchId, runId]);
	const runQuery = useQuery(homeRunQueryOptions(runId));
	const modelRef = safeText(asRecord(runQuery.data?.run.metadata)?.modelRef);
	const modelCatalog = useQuery({
		...modelCatalogQueryOptions(),
		enabled: Boolean(modelRef),
		staleTime: 60_000,
	});
	const traceQuery = useQuery(homeRunTraceQueryOptions(runId));
	const eventsQuery = useQuery({
		...osQuery.kernelRuntime.readRunEvents.queryOptions({
			input: { runId, limit: 100 },
		}),
		meta: LIVE_QUERY_META,
	});
	const names = useTediNames();
	// A run that delegated opens on its delegation: that is where the work is.
	const shownBranchId =
		selectedBranchId ?? runQuery.data?.run.childRunId ?? undefined;
	const branch = shownBranchId
		? (traceQuery.data?.trace.branches.find(
				(candidate) => candidate.childRunId === shownBranchId,
			) ??
			(runQuery.data ? runBranch(runQuery.data.run, shownBranchId) : undefined))
		: undefined;
	const evidenceQuery = useQuery({
		...homeChildRunEvidenceQueryOptions(
			branch?.delegatedTediId ?? "",
			branch?.childRunId ?? "",
		),
		enabled: Boolean(branch),
		meta: LIVE_QUERY_META,
	});

	const title = executionTitle(
		shownBranchId,
		branch ? (names[branch.delegatedTediId] ?? UNNAMED_TEDI) : undefined,
	);

	if (!embedded) {
		const run = runQuery.data?.run;
		if (!run) {
			return (
				<DetailLayout
					width="lg"
					back={<PageBack render={<Link href="/chat" />}>Chat</PageBack>}
					isPending={runQuery.isPending}
					error={
						<DetailUnavailable
							resource="Home run"
							error={runQuery.error}
							onRetry={() => runQuery.refetch()}
							retrying={runQuery.isFetching}
						/>
					}
				/>
			);
		}
		if (!traceQuery.data) {
			return (
				<HomeExecutionFrame run={run} title={title}>
					<PageSection aria-label="Saved run">
						<ChatMarkdown
							content={
								safeText(asRecord(run.metadata)?.childRunPreview) ??
								run.progress?.detail ??
								"The saved run is available."
							}
						/>
					</PageSection>
					{traceQuery.isError ? (
						<DetailUnavailable
							resource="Activity record"
							error={traceQuery.error}
							onRetry={() => traceQuery.refetch()}
							retrying={traceQuery.isFetching}
						/>
					) : (
						<div
							aria-busy="true"
							aria-label="Loading activity record"
							className="grid gap-2"
						>
							<Skeleton className="h-5 w-48" />
							<Skeleton className="h-20 w-full" />
						</div>
					)}
				</HomeExecutionFrame>
			);
		}
	}
	if (
		runQuery.isError ||
		traceQuery.isError ||
		(runQuery.data && traceQuery.isPending)
	) {
		return (
			<Page width="lg">
				{runQuery.data ? (
					<PageSection aria-label="Saved run">
						<Text as="h2" weight="medium">
							{title}
						</Text>
						<RunStatusChip status={runQuery.data.run.status} />
						<ChatMarkdown
							content={
								safeText(
									asRecord(runQuery.data.run.metadata)?.childRunPreview,
								) ??
								runQuery.data.run.progress?.detail ??
								(traceQuery.isError
									? "The saved run is available. Its activity record could not be loaded."
									: "The saved run is available. Its activity record is still loading.")
							}
						/>
						<Link
							href={`/chat?conversation=${runQuery.data.run.conversationId}`}
						>
							Back to conversation
						</Link>
					</PageSection>
				) : null}
				{runQuery.data && traceQuery.isPending ? (
					<LoadingArea className="h-20" label="Loading activity record" />
				) : null}
				{runQuery.isError ? (
					<DetailUnavailable
						resource="Home run"
						error={runQuery.error}
						onRetry={() => runQuery.refetch()}
						retrying={runQuery.isFetching}
					/>
				) : null}
				{traceQuery.isError ? (
					<DetailUnavailable
						resource="Activity record"
						error={traceQuery.error}
						onRetry={() => traceQuery.refetch()}
						retrying={traceQuery.isFetching}
					/>
				) : null}
			</Page>
		);
	}
	if (runQuery.isPending || traceQuery.isPending) {
		return (
			<Page width="lg">
				<LoadingArea className="h-64" label="Loading Home run" />
			</Page>
		);
	}
	if (!runQuery.data || !traceQuery.data) return null;

	return (
		<HomeExecutionDetailView
			run={runQuery.data.run}
			trace={traceQuery.data.trace}
			model={modelCatalog.data?.models.find((model) => model.ref === modelRef)}
			branchId={shownBranchId}
			onSelectBranch={setSelectedBranchId}
			evidence={evidenceQuery.data?.evidence}
			evidenceError={evidenceQuery.error}
			tediNames={names}
			embedded={embedded}
			events={eventsQuery.data?.events}
			eventsError={eventsQuery.error}
		/>
	);
}
