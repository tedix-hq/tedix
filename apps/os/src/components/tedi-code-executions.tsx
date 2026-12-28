import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type * as z from "zod";
import type { TediCodeExecutionSchema } from "@tedix/api-contract/schemas/tedi-durable-code";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListEmpty, ListState } from "@/components/list-state";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { absoluteTime } from "@/lib/time";

type Execution = z.infer<typeof TediCodeExecutionSchema>;
type Call = Execution["log"][number];

const STATUS: Record<
	Execution["status"],
	{ label: string; variant: "secondary" | "success" | "warning" | "error" }
> = {
	running: { label: "Running", variant: "secondary" },
	paused: { label: "Waiting for approval", variant: "warning" },
	completed: { label: "Completed", variant: "success" },
	error: { label: "Failed", variant: "error" },
	rejected: { label: "Rejected", variant: "secondary" },
	rolled_back: { label: "Undone", variant: "secondary" },
};

const CALL_STATE: Record<Call["state"], string> = {
	executing: "running",
	applied: "done",
	pending: "waiting for approval",
	reverted: "undone",
	error: "failed",
};

const CODE_CLASS =
	"m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-kumo-tint p-2 text-xs";
const CHANGED = "This code has moved on since you opened it. Check it again.";

/** The action a paused execution is waiting on, if any. */
function pendingCall(execution: Execution): Call | undefined {
	return execution.status === "paused"
		? execution.log.find((call) => call.state === "pending")
		: undefined;
}

function ExecutionRow({
	tediId,
	execution,
	canDecide,
}: {
	tediId: string;
	execution: Execution;
	canDecide: boolean;
}) {
	const queryClient = useQueryClient();
	const pending = pendingCall(execution);
	const settle = useMutation({
		mutationFn: async (input: {
			decision: "approve" | "reject";
			seq: number;
		}) => {
			const target = { tediId, executionId: execution.id };
			if (input.decision === "reject") {
				const result = await osApi.tedis.rejectTediCodeExecution({
					...target,
					seq: input.seq,
				});
				if (!result.ok) throw new Error(CHANGED);
				return;
			}
			// Approval names only the execution, so confirm it still waits on the
			// action this person was shown before approving.
			const current = await osApi.tedis.getTediCodeExecution(target);
			if (!("id" in current) || pendingCall(current)?.seq !== input.seq)
				throw new Error(CHANGED);
			await osApi.tedis.approveTediCodeExecution(target);
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
	});
	const status = STATUS[execution.status];
	const started = absoluteTime(new Date(execution.createdAt).toISOString());
	const decide = (decision: "approve" | "reject") =>
		pending && settle.mutate({ decision, seq: pending.seq });

	return (
		<li className="grid min-w-0 gap-2">
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant={status.variant}>{status.label}</Badge>
				<Text role="label" tone="secondary">
					Started {started}
				</Text>
			</div>
			{pending && (
				<>
					<Text role="label" className="break-words">
						Wants to use {pending.connector}.{pending.method} with:
					</Text>
					<pre className={CODE_CLASS}>
						{JSON.stringify(pending.args, null, 2)}
					</pre>
					{canDecide ? (
						<div className="flex flex-wrap items-center gap-2">
							<Button
								size="sm"
								aria-label={`Approve code started ${started}`}
								disabled={settle.isPending}
								onClick={() => decide("approve")}
							>
								Approve
							</Button>
							<Button
								variant="outline"
								size="sm"
								aria-label={`Reject code started ${started}`}
								disabled={settle.isPending}
								onClick={() => decide("reject")}
							>
								Reject
							</Button>
						</div>
					) : (
						<Text role="label" tone="secondary">
							To approve or reject this, you need the Edit tedis permission.
						</Text>
					)}
				</>
			)}
			{settle.isError && (
				<div role="alert" className="max-w-full break-words">
					<Text role="label" tone="error">
						{errorMessage(settle.error, "The decision could not be confirmed.")}
					</Text>
				</div>
			)}
			{execution.error && (
				<Text role="label" tone="error" className="break-words">
					{execution.error}
				</Text>
			)}
			<Collapsible>
				<CollapsibleDefaultTrigger>Code and steps</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="grid min-w-0 gap-2 pt-2">
						<pre className={CODE_CLASS}>{execution.code}</pre>
						<ul className="grid gap-1">
							{execution.log.map((call) => (
								<li key={call.seq}>
									<Text role="label" className="break-words">
										{call.connector}.{call.method}: {CALL_STATE[call.state]}
									</Text>
								</li>
							))}
						</ul>
						{!!execution.logOmitted && (
							<Text role="label" tone="secondary">
								{execution.logOmitted} more steps are not shown.
							</Text>
						)}
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		</li>
	);
}

export function TediCodeExecutions({ tediId }: { tediId: string }) {
	const canDecide = useCanManageTedis();
	const list = useQuery({
		...osQuery.tedis.listTediCodeExecutions.queryOptions({
			input: { tediId, limit: 20 },
		}),
		refetchInterval: (query) =>
			query.state.data?.executions.some((item) => item.status === "running")
				? 15_000
				: false,
	});
	return (
		<section className="grid min-w-0 gap-3" aria-label="Code it has run">
			<SectionTitle>Code it has run</SectionTitle>
			<Text role="label" tone="secondary">
				Code that people and agents ran on this tedi directly. Code from a chat
				is not listed here.
			</Text>
			<ListState
				query={list}
				label="code runs"
				isEmpty={list.data?.executions.length === 0}
				empty={
					<ListEmpty
						title="No code runs yet"
						description="When someone runs code on this tedi directly, it appears here with anything that needs approval."
					/>
				}
			>
				<ul className="grid gap-4">
					{list.data?.executions.map((execution) => (
						<ExecutionRow
							key={execution.id}
							tediId={tediId}
							execution={execution}
							canDecide={canDecide}
						/>
					))}
				</ul>
			</ListState>
		</section>
	);
}
