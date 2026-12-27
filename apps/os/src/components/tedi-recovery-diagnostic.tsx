import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TediRuntimeRecoveryDiagnosticResponse } from "@tedix/api-contract/schemas/tedi-runtime-diagnostics";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import { Input } from "@/components/kumo/input";
import { Loader } from "@/components/kumo/loader";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

function RecoveryDiagnosticResult({
	data,
	error,
	pending,
	onRetry,
}: {
	data?: TediRuntimeRecoveryDiagnosticResponse;
	error?: unknown;
	pending?: boolean;
	onRetry: () => unknown;
}) {
	if (pending)
		return (
			<div className="flex items-center" aria-live="polite">
				<Loader size="sm" aria-hidden="true" />
				<span className="sr-only">Reading recovery state…</span>
			</div>
		);
	if (error)
		return (
			<LoadError
				title="Could not read the state of that chat"
				error={error}
				onRetry={onRetry}
			/>
		);
	if (!data)
		return (
			<p>Recovery state is unknown until you inspect an existing session.</p>
		);
	return (
		<div className="space-y-2">
			<p>
				Scheduling: {data.scheduling}. Live tasks: {data.taskCount}. Pending
				submissions: {data.submissionCount}.
			</p>
			<p>
				Observed {absoluteTime(data.sampledAt)}.{" "}
				{data.operation
					? `Operation ${data.operation.operationId}: ${data.operation.status}.`
					: "No individual operation requested."}
			</p>
			{data.tasks.map((task) => (
				<p key={task.id}>
					Task {task.id}: {task.kind}, {task.view}
					{task.blockedReason ? ` (${task.blockedReason})` : ""}
					{task.view === "sleeping"
						? task.sleepUntil !== undefined
							? `; sleeping until ${absoluteTime(new Date(task.sleepUntil).toISOString())}`
							: "; sleep deadline unknown"
						: ""}
					{task.restarts !== undefined
						? `; interrupted restarts: ${task.restarts}`
						: "; restart count unknown"}
					{task.waitingOn.length
						? `; waiting on ${task.waitingOn.join(", ")}${task.waitingOnTruncated ? "…" : ""}`
						: ""}
					{task.abortRequested ? "; cancellation requested" : ""}.
				</p>
			))}
			{data.submissions.map((row) => (
				<p key={row.id}>
					Submission {row.id}
					{row.operationId ? `, operation ${row.operationId}` : ""}:{" "}
					{row.status}.
				</p>
			))}
			{data.truncated && (
				<p>
					Showing the first 50 tasks and submissions. Counts include all
					matching rows.
				</p>
			)}
			<p>
				This view only reads the current state. Normal agent recovery can
				continue when an existing session wakes.
			</p>
		</div>
	);
}

export function TediRecoveryDiagnostic({ tediId }: { tediId: string }) {
	const authority = useOsOperationalContext();
	const allowed =
		authority.data?.authority.permissions.includes("platform:admin") ?? false;
	const [sessionKey, setSessionKey] = useState("");
	const [operationId, setOperationId] = useState("");
	const [request, setRequest] = useState<{
		tediId: string;
		sessionKey: string;
		operationId?: string;
	} | null>(null);
	// A changed target or authority requires another explicit inspection click.
	useEffect(() => {
		setRequest(null);
	}, [tediId, allowed]);
	const requestedTargetMatches = request?.tediId === tediId;
	const diagnostic = useQuery({
		...osQuery.tedis.inspectRuntimeRecovery.queryOptions({
			input: requestedTargetMatches
				? request!
				: { tediId, sessionKey: "not-requested" },
		}),
		enabled: allowed && requestedTargetMatches,
		retry: false,
		staleTime: Infinity,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	if (!allowed) return null;
	return (
		<Card className="md:col-span-2">
			<CardHeader>
				<CardTitle>Check a stuck chat</CardTitle>
			</CardHeader>
			<CardContent className="space-y-3">
				<p>
					Inspect native task metadata for an existing session. No model or tool
					payloads are returned.
				</p>
				<Input
					aria-label="Exact session key"
					placeholder="Exact session key"
					value={sessionKey}
					maxLength={512}
					onChange={(event) => setSessionKey(event.target.value)}
				/>
				<Input
					aria-label="Exact operation id (optional)"
					placeholder="Exact operation id (optional)"
					value={operationId}
					maxLength={512}
					onChange={(event) => setOperationId(event.target.value)}
				/>
				<Button
					disabled={
						!sessionKey ||
						sessionKey !== sessionKey.trim() ||
						operationId !== operationId.trim() ||
						diagnostic.isFetching
					}
					onClick={() => {
						const next = {
							tediId,
							sessionKey,
							...(operationId ? { operationId } : {}),
						};
						if (
							request?.tediId === tediId &&
							request?.sessionKey === sessionKey &&
							request?.operationId === next.operationId
						)
							void diagnostic.refetch();
						else setRequest(next);
					}}
				>
					Inspect recovery
				</Button>
				<RecoveryDiagnosticResult
					data={requestedTargetMatches ? diagnostic.data : undefined}
					error={requestedTargetMatches ? diagnostic.error : undefined}
					pending={requestedTargetMatches && diagnostic.isFetching}
					onRetry={() => diagnostic.refetch()}
				/>
			</CardContent>
		</Card>
	);
}
