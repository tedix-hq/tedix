import { useQuery } from "@tanstack/react-query";
import type { OutboundRecord } from "@tedix/api-contract/schemas/outbound";
import { LoadingArea } from "@/components/loading-area";
import {
	OutboundReviewCard,
	type OutboundReviewCardProps,
} from "@/components/outbound-review-card";
import {
	WorkReadNotice,
	useWorkReadFailure,
} from "@/components/work-read-region";
import { osQuery } from "@/lib/os-query-options";
import { workRefreshOptions } from "@/lib/work-refresh";

export function OutboundCard({
	workItemId,
	preview,
	presentation,
	...navigation
}: {
	workItemId: string;
	preview?: OutboundRecord;
} & Omit<OutboundReviewCardProps, "record">) {
	const query = useQuery({
		...osQuery.workInteractions.outbound.get.queryOptions({
			input: { workItemId },
		}),
		placeholderData: preview?.workItemId === workItemId ? preview : undefined,
		...workRefreshOptions,
	});
	const record =
		query.data ?? (preview?.workItemId === workItemId ? preview : undefined);
	const failed = query.isError;
	const inRegion = useWorkReadFailure(
		failed
			? {
					error: query.error,
					retrying: query.isFetching,
					retry: query.refetch,
				}
			: undefined,
	);
	const notice = !inRegion && (
		<WorkReadNotice
			failed={failed}
			partial={Boolean(record)}
			retry={query.refetch}
			retrying={query.isFetching}
			errors={[query.error ?? query.failureReason]}
		/>
	);
	if (!record)
		return failed ? notice : <LoadingArea label="Loading outbound draft" />;
	return (
		<>
			{notice}
			<OutboundReviewCard
				key={`${record.workItemId}:${record.version}`}
				record={record}
				presentation={presentation}
				{...navigation}
			/>
		</>
	);
}
