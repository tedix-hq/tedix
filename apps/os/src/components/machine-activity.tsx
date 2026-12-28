import {
	CaretRight,
	Check,
	Cloud,
	Desktop,
	FileText,
	GitCommit,
	type Icon,
	ListChecks,
	MagnifyingGlass,
	PencilSimple,
	Robot,
	Terminal,
	Warning,
	Wrench,
} from "@phosphor-icons/react";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Loader } from "@/components/kumo/loader";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	type MachineAction,
	type MachineActionKind,
	machineActionFailed,
	summarizeMachineActions,
} from "@/lib/machine-activity";
import { cn } from "@/lib/utils";
import { JobProgress } from "./job-progress";
import { MachineActionDetail } from "./machine-action-detail";
import {
	type MachineToolCallResult,
	readMachineToolCallResult,
} from "./machine-tool-call-result";

const KIND: Record<MachineActionKind, { label: string; icon: Icon }> = {
	read: { label: "Read", icon: FileText },
	search: { label: "Search", icon: MagnifyingGlass },
	commits: { label: "Commits", icon: GitCommit },
	commit: { label: "Commit", icon: GitCommit },
	ci: { label: "CI", icon: ListChecks },
	ci_log: { label: "CI log", icon: ListChecks },
	runner: { label: "Agent status", icon: Robot },
	edit: { label: "Edit", icon: PencilSimple },
	write: { label: "Write", icon: PencilSimple },
	command: { label: "Command", icon: Terminal },
	machines: { label: "Machines", icon: Desktop },
	other: { label: "Machine", icon: Wrench },
};

const STATUS_LABEL = {
	running: "Running",
	waiting: "Waiting",
	done: "Done",
	failed: "Failed",
} as const;

function MachineActionRow({
	action,
	loadFull,
}: {
	action: MachineAction;
	loadFull: (callId: string) => Promise<MachineToolCallResult>;
}) {
	const [open, setOpen] = useState(false);
	const { label, icon: KindIcon } = KIND[action.kind];
	const waitSeconds = Math.floor((action.queueWaitMs ?? 0) / 1_000);
	const failed = machineActionFailed(action);
	return (
		<li
			data-slot="machine-action"
			data-action-kind={action.kind}
			data-action-status={action.status}
			className="min-w-0"
		>
			<Collapsible open={open} onOpenChange={setOpen}>
				<CollapsibleTrigger className="flex w-full min-w-0 flex-wrap gap-x-2 gap-y-0 px-1.5">
					<span className="flex min-w-0 flex-1 basis-40 items-center gap-2">
						<KindIcon size={15} aria-hidden className="shrink-0" />
						<Text as="span" weight="medium" className="shrink-0">
							{label}
						</Text>
						<Text
							as="span"
							tone="mono-secondary"
							truncate
							className="min-w-0 flex-1"
							title={action.target}
						>
							{action.target}
						</Text>
					</span>
					<span className="ml-auto flex min-w-0 items-center gap-2">
						{action.machine ? (
							<Text
								as="span"
								role="label"
								tone="secondary"
								truncate
								className="max-w-40"
								data-slot="machine-action-machine"
							>
								{action.machine}
							</Text>
						) : null}
						{waitSeconds >= 1 ? (
							<Badge variant="outline">Waited {waitSeconds} s</Badge>
						) : null}
						{action.status === "running" ? (
							<Loader aria-label="Running" size={14} />
						) : action.status === "waiting" ? (
							<Badge variant="outline">{STATUS_LABEL.waiting}</Badge>
						) : failed ? (
							<Badge variant="error">
								{action.status === "failed"
									? STATUS_LABEL.failed
									: `Exit ${action.exitCode}`}
							</Badge>
						) : (
							<Check
								size={14}
								className="shrink-0 text-kumo-success"
								aria-label={STATUS_LABEL.done}
							/>
						)}
						<CaretRight
							size={12}
							aria-hidden
							className={cn(
								"shrink-0 transition-transform motion-reduce:transition-none",
								open && "rotate-90",
							)}
						/>
					</span>
				</CollapsibleTrigger>
				<CollapsibleContent>
					{open ? (
						<MachineActionDetail action={action} loadFull={loadFull} />
					) : null}
				</CollapsibleContent>
			</Collapsible>
		</li>
	);
}

/**
 * What a tedi did on a machine during one turn, in the chat: one line per
 * action with its target, the machine and how it went; opening a line shows
 * the result, an edit's change or a command's output. Several actions fold
 * into one summary line.
 */
export function MachineActivity({
	actions,
	loadFull = readMachineToolCallResult,
	onRunInCloud,
}: {
	actions: readonly MachineAction[];
	loadFull?: (callId: string) => Promise<MachineToolCallResult>;
	/** Set while the offers may still be taken; pressing sends the task to a cloud computer. */
	onRunInCloud?: (task: string, machine: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const [taken, setTaken] = useState<ReadonlySet<string>>(new Set());
	if (actions.length === 0) return null;
	const jobs = actions.filter((a) => a.background && a.callId && !a.cloudOffer);
	if (jobs.length) {
		const rest = actions.filter((a) => !jobs.includes(a));
		return (
			<>
				{jobs.map((action) => (
					<li className="w-full min-w-0" key={action.callId}>
						<JobProgress action={action} load={loadFull} />
					</li>
				))}
				<MachineActivity
					actions={rest}
					loadFull={loadFull}
					onRunInCloud={onRunInCloud}
				/>
			</>
		);
	}
	const offers = onRunInCloud
		? actions.filter((action) => action.cloudOffer && !taken.has(action.key))
		: [];
	const rows = (
		<ul
			aria-label="Actions on the computer"
			className="m-0 flex min-w-0 list-none flex-col p-0"
		>
			{actions.map((action) => (
				<MachineActionRow
					key={action.key}
					action={action}
					loadFull={loadFull}
				/>
			))}
		</ul>
	);
	const running = actions.some((action) => action.status === "running");
	const failed = actions.filter(machineActionFailed).length;
	const waiting = actions.filter(
		(action) => action.status === "waiting",
	).length;
	const machines = [...new Set(actions.map((action) => action.machine))];
	const offerCards = offers.map((action) => (
		<Surface
			key={action.key}
			tier="panel"
			data-slot="cloud-computer-offer"
			className="mt-1.5 flex w-full min-w-0 flex-wrap items-center gap-3 px-3.5 py-2.5"
		>
			<Text as="span" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
				{action.machine || "The computer"} is offline or asleep, so nothing ran.
			</Text>
			<Button
				size="sm"
				icon={<Cloud size={14} />}
				onClick={() => {
					setTaken((prev) => new Set(prev).add(action.key));
					onRunInCloud?.(action.cloudOffer ?? "", action.machine);
				}}
			>
				Run on a cloud computer
			</Button>
		</Surface>
	));
	return (
		<li data-slot="machine-activity" className="flex w-full min-w-0">
			<div className="min-w-0 max-w-[860px] flex-1">
				{actions.length === 1 ? (
					rows
				) : (
					<Collapsible open={open} onOpenChange={setOpen}>
						<CollapsibleTrigger className="flex w-full min-w-0 flex-wrap gap-x-2 gap-y-0 px-1.5">
							<span className="flex min-w-0 flex-1 basis-full sm:basis-40 items-center gap-2">
								{running ? (
									<Loader aria-label="Working on the computer" size={15} />
								) : (
									<Desktop size={15} aria-hidden className="shrink-0" />
								)}
								<Text
									as="span"
									className="min-w-0 flex-1 [overflow-wrap:anywhere]"
								>
									{summarizeMachineActions(actions)}
								</Text>
							</span>
							<span className="ml-auto flex min-w-0 items-center gap-2">
								{machines.length === 1 && machines[0] ? (
									<Text
										as="span"
										role="label"
										tone="secondary"
										truncate
										className="max-w-40"
									>
										{machines[0]}
									</Text>
								) : null}
								{failed ? <Badge variant="error">{failed} failed</Badge> : null}
								{waiting ? (
									<Badge variant="outline">{waiting} waiting</Badge>
								) : null}
								<CaretRight
									size={12}
									aria-hidden
									className={cn(
										"shrink-0 transition-transform motion-reduce:transition-none",
										open && "rotate-90",
									)}
								/>
							</span>
						</CollapsibleTrigger>
						<CollapsibleContent className="ml-3 border-kumo-hairline border-l pl-1.5">
							{rows}
						</CollapsibleContent>
					</Collapsible>
				)}
				{offerCards}
			</div>
		</li>
	);
}
