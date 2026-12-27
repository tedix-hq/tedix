import { useQuery } from "@tanstack/react-query";
import type { ListedMachineToolCallSchema } from "@tedix/api-contract/schemas/machine-tool-calls";
import { useId, useState } from "react";
import type * as z from "zod";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { WorkListSkeleton } from "@/components/work-surface-primitives";
import type { MachineCallsSearch } from "@/lib/machine-calls-search";
import type { MachineAction } from "@/lib/machine-activity";
import { plainToolTitle } from "@/lib/approval-titles";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";
import { useTediNames } from "@/lib/use-tedi-names";
import { MachineActionDetail } from "./machine-action-detail";
import {
	type MachineToolCallResult,
	readMachineToolCallResult,
} from "./machine-tool-call-result";

type ListedCall = z.infer<typeof ListedMachineToolCallSchema>;

const CALL_STATUS: Record<
	ListedCall["status"],
	{ label: string; action: MachineAction["status"] }
> = {
	pending: { label: "Waiting", action: "waiting" },
	claimed: { label: "Running", action: "running" },
	done: { label: "Done", action: "done" },
	failed: { label: "Failed", action: "failed" },
	expired: { label: "Expired", action: "failed" },
};

function listedCallAction(call: ListedCall): MachineAction {
	const first = Object.values(call.input)[0];
	return {
		key: call.callId,
		kind: "other",
		target: typeof first === "string" ? first : call.tool,
		machine: call.machine,
		status: CALL_STATUS[call.status].action,
		text: "",
		cut: (call.resultChars ?? 0) > 0,
		error: call.error ?? null,
		exitCode: null,
		change: null,
		callId: call.callId,
	};
}

/**
 * Recent tool calls made on machines, newest first, each with its status and
 * time. Opening one shows the same detail as in the chat.
 */
function MachineToolCallHistory({
	calls,
	loadFull = readMachineToolCallResult,
}: {
	calls: readonly ListedCall[];
	loadFull?: (callId: string) => Promise<MachineToolCallResult>;
}) {
	const [openId, setOpenId] = useState<string | null>(null);
	const detailsIdPrefix = useId();
	if (calls.length === 0)
		return (
			<Text role="label" tone="secondary">
				No requests to use a computer in the last 24 hours.
			</Text>
		);
	return (
		<ul
			aria-label="Recent computer requests"
			className="m-0 flex min-w-0 list-none flex-col p-0"
		>
			{calls.map((call) => {
				const action = listedCallAction(call);
				const open = openId === call.callId;
				const detailsId = `${detailsIdPrefix}-${call.callId}`;
				return (
					<li key={call.callId} data-slot="machine-call" className="min-w-0">
						<Button
							type="button"
							variant="ghost"
							size="sm"
							aria-expanded={open}
							aria-controls={open ? detailsId : undefined}
							onClick={() => setOpenId(open ? null : call.callId)}
							className="w-full min-w-0 justify-start gap-2 px-1.5 text-start focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-focus"
						>
							<Text as="span" weight="medium" className="shrink-0">
								{plainToolTitle(call.tool)}
							</Text>
							<Text
								as="span"
								tone="mono-secondary"
								truncate
								className="min-w-0 flex-1"
							>
								{action.target}
							</Text>
							<Badge
								variant={
									action.status === "failed"
										? "error"
										: action.status === "done"
											? "secondary"
											: "outline"
								}
							>
								{CALL_STATUS[call.status].label}
							</Badge>
							<Text
								as="span"
								role="label"
								tone="secondary"
								className="shrink-0"
							>
								{absoluteTime(call.createdAt)}
							</Text>
						</Button>
						{open ? (
							<MachineActionDetail
								id={detailsId}
								action={action}
								loadFull={loadFull}
							/>
						) : null}
					</li>
				);
			})}
		</ul>
	);
}

const ALL_CALLERS = "__all__";

/** Loads the last day of machine tool calls; owners and admins only. */
export function MachineToolCallHistoryPanel({
	search,
	onSearchChange,
}: {
	search: MachineCallsSearch;
	onSearchChange: (search: MachineCallsSearch) => void;
}) {
	const names = useTediNames();
	const writesOnly = search.kind === "writes";
	const query = useQuery(
		osQuery.machines.listToolCalls.queryOptions({
			input: { order: "newest", writesOnly, limit: 50 },
		}),
	);
	if (query.isPending)
		return <WorkListSkeleton rows={4} label="Loading computer requests" />;
	if (query.isError)
		return (
			<LoadError
				title="Could not load the computer requests"
				error={query.error}
				onRetry={() => void query.refetch()}
			/>
		);
	const callerIds = [
		...new Set(
			query.data.calls
				.filter((call) => call.requestedBy.type === "tedi")
				.map((call) => call.requestedBy.id),
		),
	];
	if (search.caller && !callerIds.includes(search.caller))
		callerIds.push(search.caller);
	const calls = search.caller
		? query.data.calls.filter(
				(call) =>
					call.requestedBy.type === "tedi" &&
					call.requestedBy.id === search.caller,
			)
		: query.data.calls;
	return (
		<div className="grid min-w-0 gap-2">
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Select
					value={search.caller || ALL_CALLERS}
					onValueChange={(value) =>
						onSearchChange({
							...search,
							caller: !value || value === ALL_CALLERS ? "" : value,
						})
					}
				>
					<SelectTrigger aria-label="Tedi" size="sm">
						<SelectValue>
							{search.caller ? (names[search.caller] ?? "A tedi") : "All tedis"}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={ALL_CALLERS}>All tedis</SelectItem>
						{callerIds.map((id) => (
							<SelectItem key={id} value={id}>
								{names[id] ?? "A tedi"}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<SegmentedControl
					ariaLabel="Request type"
					compact
					value={search.kind}
					onValueChange={(kind) => onSearchChange({ ...search, kind })}
					options={[
						{ value: "all", label: "All" },
						{ value: "writes", label: "Changes" },
					]}
				/>
			</div>
			<MachineToolCallHistory calls={calls} />
		</div>
	);
}
