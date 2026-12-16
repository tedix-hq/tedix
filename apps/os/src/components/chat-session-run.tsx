import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ListWorkAgentSessionsResultSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type * as z from "zod";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { ListSkeleton } from "@/components/list-skeleton";
import { WorkItemRunSection } from "@/components/work-item-run-section";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import {
	workItemAttemptsQueryOptions,
	workItemDetailQueryOptions,
	workItemListQueryOptions,
	workItemReadinessQueryOptions,
	workItemRunStepsQueryOptions,
} from "@/lib/query-options/work";

type Session = z.output<
	typeof ListWorkAgentSessionsResultSchema
>["sessions"][number];

export function ChatSessionRun({
	session,
	workItemId,
}: {
	session: Session;
	workItemId: string;
}) {
	if (session.harness === "tedi") {
		// The Sessions projection keys hosted rows by their Work Attempt ID.
		return (
			<SessionAttempt
				workItemId={workItemId}
				attemptId={session.id}
				delivery="workstation"
			/>
		);
	}
	return (
		<LocalSessionAttempt
			key={`${workItemId}:${session.sessionKey}`}
			workItemId={workItemId}
			sessionKey={session.sessionKey}
			observedAt={session.lastEventAt}
		/>
	);
}

function LocalSessionAttempt({
	workItemId,
	sessionKey,
	observedAt,
}: {
	workItemId: string;
	sessionKey: string;
	observedAt: string;
}) {
	const attempts = useQuery(workItemAttemptsQueryOptions(workItemId));
	const [pinnedAttemptId, setPinnedAttemptId] = useState<string>();
	const exactSessionKey = sessionKey.startsWith("t3:")
		? sessionKey
		: `t3:${sessionKey}`;
	const match = attempts.data?.data.find(
		(row) =>
			row.externalSessionKey === exactSessionKey &&
			Date.parse(row.startedAt) <= Date.parse(observedAt),
	);
	if (match && !pinnedAttemptId) setPinnedAttemptId(match.id);
	if (pinnedAttemptId)
		return (
			<SessionAttempt
				workItemId={workItemId}
				attemptId={pinnedAttemptId}
				delivery="runner"
			/>
		);
	if (attempts.isPending)
		return (
			<div className="p-3" role="status" aria-label="Loading linked run">
				<ListSkeleton />
			</div>
		);
	if (attempts.isError)
		return (
			<div className="p-3">
				<LoadError
					title="Could not read the linked run"
					error={attempts.error}
					onRetry={() => void attempts.refetch()}
					retrying={attempts.isFetching}
				/>
			</div>
		);
	return <p>No Work run is available for this thread.</p>;
}

function SessionAttempt({
	workItemId,
	attemptId,
	delivery,
}: {
	workItemId: string;
	attemptId: string;
	delivery: "runner" | "workstation";
}) {
	const { data: viewer } = useQuery(userProfileQueryOptions());
	const { data: detail } = useQuery(workItemDetailQueryOptions(workItemId));
	const work = detail?.workItem;
	const { data: attempts } = useQuery(workItemAttemptsQueryOptions(workItemId));
	const { data: run } = useQuery(
		workItemRunStepsQueryOptions(workItemId, attemptId),
	);
	const isOperator = detail?.canComplete === true;
	const current = Boolean(run?.live && attempts?.data[0]?.id === attemptId);
	const runner = run?.runner;
	return (
		<div className="grid gap-3 p-3">
			{run ? (
				<p className="m-0 text-kumo-subtle">
					{[
						run.live ? "Live" : "Offline",
						runner?.machine ??
							(delivery === "workstation" ? "Tedix Cloud" : "Host unavailable"),
						runner?.modelProvider,
					]
						.filter(Boolean)
						.join(" · ")}
				</p>
			) : null}
			<WorkItemRunSection
				itemId={workItemId}
				exactAttempt={{
					id: attemptId,
					canFollowUp: current && (delivery === "workstation" || isOperator),
					delivery,
				}}
			/>
			{current && isOperator && viewer && work?.projectId ? (
				<LinkedWork
					projectId={work.projectId}
					parentId={workItemId}
					viewerId={viewer.id}
				/>
			) : null}
		</div>
	);
}

function LinkedWork({
	projectId,
	parentId,
	viewerId,
}: {
	projectId: string;
	parentId: string;
	viewerId: string;
}) {
	const work = useQuery(
		workItemListQueryOptions({
			disposition: "accepted",
			projectId,
			limit: 100,
			offset: 0,
		}),
	);
	const children = work.data?.data.filter(
		(item) =>
			item.parentWorkItemId === parentId &&
			item.accountableOwnerType === "user" &&
			item.accountableOwnerId === viewerId &&
			item.dispatchState !== null,
	);
	if (!children?.length) return null;
	return (
		<section aria-label="Linked child Work" className="grid gap-2">
			<h3 className="font-medium">Linked child Work</h3>
			{children.map((child) => (
				<ChildDispatch key={child.id} id={child.id} parentId={parentId} />
			))}
		</section>
	);
}

function ChildDispatch({ id, parentId }: { id: string; parentId: string }) {
	const client = useQueryClient();
	const { data } = useQuery(workItemDetailQueryOptions(id));
	const child = data?.workItem;
	const readiness = useQuery({
		...workItemReadinessQueryOptions(id),
		refetchInterval: 10_000,
	});
	const queue = useMutation({
		mutationFn: (version: number) =>
			osApi.workItems.updateSpecification({
				id,
				expectedWorkItemVersion: version,
				laneDispatch: { state: "ready" },
			}),
		onSettled: async () => {
			await client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			});
		},
	});
	if (
		!child ||
		child.parentWorkItemId !== parentId ||
		child.disposition !== "accepted"
	)
		return null;
	return (
		<div className="flex flex-wrap items-center gap-2">
			<Link href={`/work/items/${id}`}>{child.title}</Link>
			{child.dispatchState === "held" &&
			readiness.data?.state !== "already_running" ? (
				<Button
					type="button"
					size="sm"
					disabled={queue.isPending || readiness.isPending || readiness.isError}
					onClick={() => queue.mutate(child.version)}
				>
					Queue child Work
				</Button>
			) : (
				<span>
					{readiness.data?.state === "already_running"
						? "Running"
						: "Queued for dispatch"}
				</span>
			)}
			{queue.isError && child.dispatchState === "held" ? (
				<span role="alert">
					Dispatch unconfirmed. Check the linked Work before retrying.
				</span>
			) : null}
		</div>
	);
}
