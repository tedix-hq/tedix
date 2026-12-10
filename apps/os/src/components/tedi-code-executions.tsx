import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type * as z from "zod";
import type { TediCodeExecutionSchema } from "@tedix/api-contract/schemas/tedi-durable-code";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";

type Execution = z.infer<typeof TediCodeExecutionSchema>;

const STATUS_LABEL: Record<Execution["status"], string> = {
	running: "Running",
	paused: "Waiting for approval",
	completed: "Completed",
	error: "Failed",
	rejected: "Rejected",
	rolled_back: "Rolled back",
};

/** The first action still waiting for a person's decision, if any. */
function pendingCall(execution: Execution) {
	return execution.status === "paused"
		? execution.log.find((call) => call.state === "pending")
		: undefined;
}

function ExecutionDetail({
	tediId,
	executionId,
}: {
	tediId: string;
	executionId: string;
}) {
	const detail = useQuery(
		osQuery.tedis.getTediCodeExecution.queryOptions({
			input: { tediId, executionId },
		}),
	);
	if (detail.isPending) return <Text role="label">Loading details…</Text>;
	if (detail.isError)
		return <LoadError title="Details are unavailable" error={detail.error} />;
	if (!("id" in detail.data))
		return <Text role="label">This execution no longer exists.</Text>;
	const execution = detail.data;
	return (
		<div className="grid gap-2">
			<pre className="max-h-48 overflow-auto rounded bg-kumo-tint p-2 text-xs">
				{execution.code}
				{execution.codeTruncated ? "\n…(truncated)" : ""}
			</pre>
			<ul className="grid gap-1">
				{execution.log.map((call) => (
					<li key={call.seq}>
						<Text role="label">
							#{call.seq} {call.connector}.{call.method}: {call.state}
						</Text>
					</li>
				))}
			</ul>
			{execution.error ? <Text role="label">{execution.error}</Text> : null}
		</div>
	);
}

export function TediCodeExecutions({ tediId }: { tediId: string }) {
	const queryClient = useQueryClient();
	const list = useQuery(
		osQuery.tedis.listTediCodeExecutions.queryOptions({
			input: { tediId, limit: 20 },
		}),
	);
	const [openId, setOpenId] = useState<string | null>(null);
	const settle = useMutation({
		mutationFn: async (input: {
			executionId: string;
			decision: "approve" | "reject";
			seq?: number;
		}) =>
		{
			if (input.decision === "approve")
				await osApi.tedis.approveTediCodeExecution({
					tediId,
					executionId: input.executionId,
				});
			else
				await osApi.tedis.rejectTediCodeExecution({
					tediId,
					executionId: input.executionId,
					seq: input.seq ?? 0,
				});
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
	});

	return (
		<section className="grid min-w-0 gap-3" aria-label="Code executions">
			<Text role="body" weight="semibold">
				Code executions
			</Text>
			{list.isPending && <Text role="label">Loading executions…</Text>}
			{list.isError && (
				<LoadError
					title="Code executions could not be loaded"
					error={list.error}
					onRetry={() => void list.refetch()}
				/>
			)}
			{settle.isError && (
				<LoadError title="The decision was not saved" error={settle.error} />
			)}
			{list.data && list.data.executions.length === 0 && (
				<Text role="label" tone="secondary">
					No code executions yet.
				</Text>
			)}
			<ul className="grid gap-3">
				{list.data?.executions.map((execution) => {
					const pending = pendingCall(execution);
					return (
						<li key={execution.id} className="grid gap-2">
							<div className="flex flex-wrap items-center gap-2">
								<Badge variant="secondary">{STATUS_LABEL[execution.status]}</Badge>
								<Text role="label" className="break-all">
									{execution.id}
								</Text>
								<Button
									variant="outline"
									size="sm"
									onClick={() =>
										setOpenId(openId === execution.id ? null : execution.id)
									}
								>
									{openId === execution.id ? "Hide details" : "Details"}
								</Button>
								{execution.status === "paused" && (
									<>
										<Button
											size="sm"
											disabled={settle.isPending}
											onClick={() =>
												settle.mutate({
													executionId: execution.id,
													decision: "approve",
												})
											}
										>
											Approve
										</Button>
										<Button
											variant="outline"
											size="sm"
											disabled={settle.isPending || !pending}
											onClick={() =>
												pending &&
												settle.mutate({
													executionId: execution.id,
													decision: "reject",
													seq: pending.seq,
												})
											}
										>
											Reject
										</Button>
									</>
								)}
							</div>
							{pending && (
								<Text role="label" tone="secondary">
									Waiting on {pending.connector}.{pending.method}
								</Text>
							)}
							{openId === execution.id && (
								<ExecutionDetail tediId={tediId} executionId={execution.id} />
							)}
						</li>
					);
				})}
			</ul>
		</section>
	);
}
