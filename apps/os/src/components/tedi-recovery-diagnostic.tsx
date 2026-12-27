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
				<span className="sr-only">Checking the session…</span>
			</div>
		);
	if (error)
		return (
			<LoadError
				title="The session could not be checked"
				error={error}
				onRetry={onRetry}
			/>
		);
	if (!data) return <p>Enter a session key to check that session.</p>;
	return (
		<div className="space-y-2">
			<p>
				Scheduling: {data.scheduling}. Jobs in progress: {data.taskCount}.
				Requests waiting: {data.submissionCount}.
			</p>
			<p>
				Checked {absoluteTime(data.sampledAt)}.{" "}
				{data.operation
					? `Operation ${data.operation.operationId}: ${data.operation.status}.`
					: "You did not ask about one operation."}
			</p>
			{data.tasks.map((task) => (
				<p key={task.id}>
					Job {task.id}: {task.kind}, {task.view}
					{task.blockedReason ? ` (${task.blockedReason})` : ""}
					{task.view === "sleeping"
						? task.sleepUntil !== undefined
							? `; sleeping until ${absoluteTime(new Date(task.sleepUntil).toISOString())}`
							: "; wake-up time unknown"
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
					Request {row.id}
					{row.operationId ? `, operation ${row.operationId}` : ""}:{" "}
					{row.status}.
				</p>
			))}
			{data.truncated && (
				<p>
					Showing the first 50 jobs and requests. The counts include all of
					them.
				</p>
			)}
			<p>
				Checking changes nothing. A stuck session can still continue by itself
				the next time it wakes.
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
				<CardTitle>Check a stuck session</CardTitle>
			</CardHeader>
			<CardContent className="space-y-3">
				<p>
					See what a session is doing or waiting for. Messages and tool details
					are not shown. Copy the key from Sessions, under Advanced.
				</p>
				<Input
					aria-label="Exact session key"
					placeholder="Exact session key"
					value={sessionKey}
					maxLength={512}
					onChange={(event) => setSessionKey(event.target.value)}
				/>
				<Input
					aria-label="Exact operation ID (optional)"
					placeholder="Exact operation ID (optional)"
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
					Check session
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
