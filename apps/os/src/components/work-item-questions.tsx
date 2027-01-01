import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { interactionSubject } from "@/lib/work-interaction-display";
import { germanCopy } from "@/shared/os-copy-de";
import {
	type InteractionRow,
	requestHref,
	requestSender,
	requestStatus,
} from "./request-rows";
import { InteractionRequestForm } from "./work-interaction-request-form";
import { namedWorkPrincipal } from "./work-operations-shared";
import type { PrincipalNames } from "./work-item-status";

/** One question that still waits for its answer. */
function TaskQuestion({
	row: { request, effectiveState },
	names,
	sender,
}: {
	row: InteractionRow;
	names: PrincipalNames;
	sender: string;
}) {
	const recipient = namedWorkPrincipal(
		request.requestedFromType,
		request.requestedFromId,
		names,
	);
	return (
		<li className="grid min-w-0 gap-1">
			<div className="flex min-w-0 items-start justify-between gap-2">
				<Link
					variant="record"
					href={requestHref(request.id)}
					className="tap-target-y min-w-0 break-words font-medium"
				>
					{interactionSubject(request)}
				</Link>
				{requestStatus(request, effectiveState)}
			</div>
			<Text role="label" tone="secondary" className="break-words">
				{germanCopy(
					`${sender} asked ${recipient}`,
					`${sender} hat ${recipient} gefragt`,
				)}{" "}
				·{" "}
				<time dateTime={request.requestedAt}>
					{absoluteTime(request.requestedAt)}
				</time>
			</Text>
		</li>
	);
}

/**
 * Questions about a task that wait for an answer; the answer itself is posted
 * under Updates. Owners and admins see all of them; everyone else sees the
 * ones they asked or received.
 */
export function WorkItemQuestions({
	itemId,
	canAsk,
	principalNames,
}: {
	itemId: string;
	canAsk: boolean;
	principalNames: PrincipalNames;
}) {
	const client = useQueryClient();
	const [asking, setAsking] = useState(false);
	const role = useOsOperationalContext().data?.authority?.role;
	const input = {
		workItemId: itemId,
		limit: 50,
		states: ["open" as const],
	};
	const { listAudit, listInbox, listOutbox } = osQuery.workInteractions;
	const lists = useQueries({
		queries:
			role === undefined
				? []
				: role === "owner" || role === "admin"
					? [{ ...listAudit.queryOptions({ input }), meta: LIVE_QUERY_META }]
					: [listInbox, listOutbox].map((list) => ({
							...list.queryOptions({ input }),
							meta: LIVE_QUERY_META,
						})),
	});
	const rows = [
		...new Map(
			lists
				.flatMap((list) => list.data?.data ?? [])
				.map((row) => [row.request.id, row] as const),
		).values(),
	].sort((a, b) => b.request.requestedAt.localeCompare(a.request.requestedAt));
	const failed = lists.find((list) => list.isError);
	if (!canAsk && !rows.length && !failed) return null;
	return (
		<PageSection aria-label={germanCopy("Questions", "Fragen")}>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>{germanCopy("Questions", "Fragen")}</SectionTitle>
					<SectionDescription>
						{germanCopy(
							"Ask someone for an answer or a decision. Their reply appears under Updates.",
							"Bitte jemanden um eine Antwort oder Entscheidung. Die Antwort steht danach unter „Aktualisierungen“.",
						)}
					</SectionDescription>
				</SectionHeading>
				{canAsk ? (
					<Button
						variant="outline"
						aria-expanded={asking}
						aria-controls="ask-for-input-form"
						onClick={() => setAsking((open) => !open)}
					>
						{asking
							? germanCopy("Close form", "Formular schließen")
							: germanCopy("Ask someone", "Jemanden fragen")}
					</Button>
				) : null}
			</SectionHeader>
			<InteractionRequestForm
				open={asking}
				taskId={itemId}
				onCreated={() => {
					setAsking(false);
					void client.invalidateQueries({
						queryKey: osQuery.workInteractions.key(),
					});
				}}
			/>
			{failed ? (
				<LoadError
					title={germanCopy(
						"Could not load questions",
						"Fragen konnten nicht geladen werden",
					)}
					error={failed.error}
					onRetry={() => void failed.refetch()}
					retrying={failed.isFetching}
				/>
			) : null}
			{rows.length ? (
				<Collection
					aria-label={germanCopy("Questions", "Fragen")}
					className="[&>li]:px-4 [&>li]:py-3"
				>
					{rows.map((row) => (
						<TaskQuestion
							key={row.request.id}
							row={row}
							names={principalNames}
							sender={requestSender(row, principalNames)}
						/>
					))}
				</Collection>
			) : null}
		</PageSection>
	);
}
