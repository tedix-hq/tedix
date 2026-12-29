import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { formatCount, humanize, sentenceCase } from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import { tediRationaleQueryOptions } from "@/lib/query-options/runs";
import { plainDecisionText } from "@/lib/decision-text";
import { absoluteTime, relativeTime } from "@/lib/time";

/** `rationaleRecords.list` uses the shared pagination cap of 100. */
const RATIONALE_LIMIT = 25;

export function MemoryDecisions({ tediId }: { tediId: string }) {
	// The generated key includes the tedi scope and page size, keeping this
	// read separate from Brain's organization-wide rationale read.
	const rationale = useQuery({
		...tediRationaleQueryOptions(tediId, RATIONALE_LIMIT),
		staleTime: 60_000,
	});
	const rationaleRefused = isAuthorizationError(rationale.error);
	const records = rationale.data?.data ?? [];
	const allSuccessful =
		records.length > 1 &&
		records.every((record) => record.outcomeStatus === "success");

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Decisions</SectionTitle>
					<SectionDescription>
						Why this tedi made recent decisions, and what happened next. You see
						decisions from tasks and from chats you can open.
					</SectionDescription>
				</SectionHeading>
				{rationale.data ? (
					<Badge variant="secondary">{rationale.data.pagination.total}</Badge>
				) : null}
			</SectionHeader>
			{rationale.isPending && <ListSkeleton rows={2} />}
			{rationale.isError && (
				<LoadError
					title={
						rationaleRefused
							? "Decisions are not readable with your access"
							: "Decisions are unavailable"
					}
					error={rationale.error}
					onRetry={() => {
						void rationale.refetch();
					}}
					retrying={rationale.isFetching}
				/>
			)}
			{rationale.data && records.length === 0 && (
				<Text as="p" role="body" tone="secondary" className="m-0">
					This tedi has recorded no decisions yet.
				</Text>
			)}
			{records.length > 0 && (
				<>
					<ul className="m-0 grid list-none gap-2 p-0">
						{records.map((record) => (
							<Surface
								render={<li />}
								key={record.id}
								className="grid min-w-0 gap-1 overflow-hidden border-kumo-hairline px-3 py-2.5"
							>
								<span className="flex flex-wrap items-center gap-1.5">
									{allSuccessful ? null : (
										<Badge
											variant={
												record.outcomeStatus === "success"
													? "success"
													: record.outcomeStatus === "failure"
														? "error"
														: record.outcomeStatus === "pending"
															? "info"
															: "warning"
											}
										>
											{sentenceCase(record.outcomeStatus)}
										</Badge>
									)}
									<Text as="span" role="label" tone="secondary">
										{sentenceCase(humanize(record.category))}
									</Text>
								</span>
								<Text
									as="span"
									role="body"
									tone="strong"
									weight="medium"
									className="truncate"
								>
									{record.action}
								</Text>
								<Text as="span" role="label" tone="secondary">
									{plainDecisionText(record.rationale)}
								</Text>
								<Text as="span" role="label" tone="secondary">
									Decided{" "}
									<time
										dateTime={record.createdAt}
										title={absoluteTime(record.createdAt)}
									>
										{relativeTime(record.createdAt)}
									</time>
									{record.workItemId && (
										<>
											{" · "}
											<Link
												variant="prose"
												href={`/work/items/${record.workItemId}`}
											>
												Open the task
											</Link>
										</>
									)}
								</Text>
							</Surface>
						))}
					</ul>
					{rationale.data?.pagination.hasMore && (
						<Text as="p" role="label" tone="secondary" className="m-0">
							Showing the latest {formatCount(records.length)} of{" "}
							{formatCount(rationale.data.pagination.total)} decisions.
						</Text>
					)}
				</>
			)}
		</PageSection>
	);
}
