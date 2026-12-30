import type { UseQueryResult } from "@tanstack/react-query";
import type { ListWorkItemAttemptsResult } from "@tedix/api-contract/schemas/work-item-detail";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import * as z from "zod";
import type { WorkFactoryCursor } from "@/lib/query-options/work";
import { WorkRoutingHistory } from "./routing-history";
import { WorkItemRoutingMode } from "./work-item-attempts";
import { WorkItemRunSection } from "./work-item-run-section";
import { WorkRunsLedger } from "./work-item-runs-ledger";
import type { PrincipalNames } from "./work-item-status";
import { PageControls, type useCursorPaging } from "./work-operations-shared";

export function WorkItemRuns({
	item,
	principalNames,
	attempts,
	attemptPaging,
	focusAttemptId,
	focusFilePath,
}: {
	item: WorkItem;
	principalNames: PrincipalNames;
	attempts: UseQueryResult<ListWorkItemAttemptsResult>;
	attemptPaging: ReturnType<typeof useCursorPaging<WorkFactoryCursor>>;
	focusAttemptId?: string;
	focusFilePath?: string;
}) {
	return (
		<>
			<WorkItemRunSection
				key={item.id}
				itemId={item.id}
				names={principalNames}
				focusAttemptId={focusAttemptId}
				focusFilePath={focusFilePath}
			/>
			{item.workKind === "coding" ? (
				<WorkItemRoutingMode
					key={`mode:${item.id}`}
					itemId={item.id}
					workKind={item.workKind}
				/>
			) : null}
			<WorkRunsLedger
				workItemId={item.id}
				attempts={attempts.data?.data ?? []}
				error={attempts.error}
				onRetry={() => attempts.refetch({ cancelRefetch: false })}
				retrying={attempts.isFetching}
				controls={
					<PageControls
						hasPrevious={attemptPaging.hasPrevious}
						hasNext={Boolean(attempts.data?.nextCursor)}
						onPrevious={attemptPaging.reset}
						onBack={attemptPaging.previous}
						onNext={() => {
							if (attempts.data?.nextCursor)
								attemptPaging.next(attempts.data.nextCursor);
						}}
					/>
				}
				principalNames={principalNames}
				repositoryWorkspaceId={
					z.uuid().safeParse(item.provenance?.workspaceId).data
				}
				focusAttemptId={focusAttemptId}
				focusFilePath={focusFilePath}
			/>
			{item.workKind === "coding" ? (
				<WorkRoutingHistory key={`routing:${item.id}`} workItemId={item.id} />
			) : null}
		</>
	);
}
