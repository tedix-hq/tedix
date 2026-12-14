import type { AgentSessionRequestSchema } from "@tedix/api-contract/schemas/agent-session-requests";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type * as z from "zod";
import { Button } from "@/components/kumo/button";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { LedgerRow } from "@/components/work-ledger-row";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { agentSessionRequestsQueryOptions } from "@/lib/query-options/work-operations";
import { osQueryKeys } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";

type SessionRequest = z.infer<typeof AgentSessionRequestSchema>;

/*
 * "Sort these for me": asks the server to classify and file your pending
 * session requests, then lists the ones that were filed and where they went.
 */
export function SessionRequestsSort({
	rows,
}: {
	rows: readonly SessionRequest[];
}) {
	const client = useQueryClient();
	const projects = useQuery(projectListQueryOptions(100));
	const [waiting, setWaiting] = useState<ReadonlySet<string>>(new Set());
	const [outcome, setOutcome] = useState<string | null>(null);
	const unfiled = rows.filter(
		(row) =>
			!row.projectId && (row.status === "open" || row.status === "in_progress"),
	);
	const sort = useMutation({
		mutationFn: () =>
			osApi.workAgentSessions.classifyRequests({ enabled: true, runNow: true }),
		onMutate: () => {
			setWaiting(new Set(unfiled.map((row) => row.id)));
			setOutcome(null);
		},
		onSuccess: async (result) => {
			const pending = result.pass?.pending ?? 0;
			setOutcome(
				result.pass?.state === "processed"
					? pending
						? `Sorted one batch. ${pending} still waiting; they are filed in the background.`
						: "Sorted. Nothing else is waiting."
					: result.queued
						? "Queued. Results appear here as they are filed."
						: result.pass
							? `Nothing was filed (${result.pass.state.replace(/_/g, " ")}).`
							: "Nothing is waiting to be sorted.",
			);
			await client.invalidateQueries({
				queryKey: osQueryKeys.agentSessionRequests(),
			});
		},
	});
	const latest = useQuery(agentSessionRequestsQueryOptions());
	const names = new Map(
		(projects.data?.data ?? []).map((project) => [project.id, project.name]),
	);
	const filed = (latest.data?.data ?? rows).filter(
		(row) => waiting.has(row.id) && row.projectId,
	);
	return (
		<div className="grid gap-3" data-session-requests-sort>
			<div className="flex flex-wrap items-center gap-3">
				<Button
					variant="secondary"
					size="sm"
					disabled={sort.isPending}
					onClick={() => sort.mutate()}
				>
					{sort.isPending ? "Sorting…" : "Sort these for me"}
				</Button>
				<Text as="span" role="label">
					{unfiled.length
						? `${unfiled.length} not filed yet.`
						: "Everything open is filed."}
				</Text>
			</div>
			{sort.error ? (
				<Text as="p" role="label" tone="error">
					Sorting failed: {errorMessage(sort.error, "Please try again")}
				</Text>
			) : null}
			{outcome ? (
				<Text as="p" role="label" aria-live="polite">
					{outcome}
				</Text>
			) : null}
			{filed.length ? (
				<Collection aria-label="Filed requests">
					{filed.map((row) => (
						<LedgerRow
							key={row.id}
							data-filed-request={row.id}
							title={<span className="min-w-0 break-words">{row.text}</span>}
							meta={`Filed to ${names.get(row.projectId ?? "") ?? "a project"}`}
						/>
					))}
				</Collection>
			) : null}
		</div>
	);
}
