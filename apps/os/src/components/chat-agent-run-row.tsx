import { CaretRight, Robot } from "@phosphor-icons/react";
import { useContext, type ReactNode } from "react";
import { HarnessMark } from "@/assets/harness-marks";
import { Avatar, AvatarFallback } from "@/components/kumo/avatar";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import type { AgentRunRef } from "@/lib/agent-run-result";
import { isAuthorizationError, isNotFoundError } from "@/lib/orpc-error";
import { formatDurationBetween } from "@/lib/time";
import { useNow } from "@/lib/use-now";
import { resolveWorkActor, workActorReference } from "@/lib/work-actor";
import { germanCopy } from "@/shared/os-copy-de";
import {
	chatPanelTabHref,
	openInPanel,
	useChatPanel,
} from "./chat-panel-context";
import { WorkActorDirectoryContext } from "./work-actor-avatar";
import { workRunStateLabel } from "./work-executor-labels";
import { useWorkItemRunRead } from "./work-item-run";

export function ChatAgentRunRow({
	agentRun,
	children,
}: {
	agentRun: AgentRunRef;
	children?: ReactNode;
}) {
	const panel = useChatPanel();
	const directory = useContext(WorkActorDirectoryContext);
	const { run, attempt, failed, runError } = useWorkItemRunRead(
		agentRun.workItemId,
	);
	const unavailable =
		failed || isAuthorizationError(runError) || isNotFoundError(runError);
	const launch = run?.steps.findLast((step) => step.kind === "started");
	const last = run?.steps.at(-1);
	const finished = last?.kind === "finished" ? last : undefined;
	const outcome = attempt?.outcome;
	const live = !unavailable && Boolean(run?.live && !outcome && !finished);
	const startedAt =
		attempt?.startedAt ?? (launch && new Date(launch.at).toISOString());
	const now = useNow(live && Boolean(startedAt));
	const elapsed = unavailable
		? null
		: formatDurationBetween(
				startedAt,
				live
					? new Date(now).toISOString()
					: (attempt?.finishedAt ??
							(finished ? new Date(finished.at).toISOString() : null)),
			);
	let status = germanCopy("Loading", "Wird geladen");
	if (unavailable) status = germanCopy("Unavailable", "Nicht verfügbar");
	else if (runError)
		status = germanCopy("Status unavailable", "Status nicht verfügbar");
	else if (run?.attemptId === null)
		status = run.usageHold
			? germanCopy("Waiting for allowance", "Wartet auf verfügbares Kontingent")
			: germanCopy("Queued", "In der Warteschlange");
	else if (outcome === "succeeded" || (finished && !outcome))
		status = germanCopy("Done", "Fertig");
	else if (attempt?.runtimeState === "paused" && !outcome)
		status = germanCopy("Paused", "Pausiert");
	else if (outcome || (live && attempt?.runtimeState))
		status = workRunStateLabel({
			runtimeState: attempt?.runtimeState ?? "running",
			outcome,
		});
	else if (live) status = germanCopy("Running", "Läuft");
	else if (run) status = germanCopy("Inactive", "Inaktiv");

	const actor = resolveWorkActor(
		workActorReference(
			unavailable
				? "external_agent"
				: (attempt?.executorType ?? "external_agent"),
			unavailable ? "" : (attempt?.executorId ?? ""),
			{ host: agentRun.executor, ...(unavailable ? {} : attempt?.metadata) },
		),
		"Agent",
		directory,
	);
	const tab = {
		kind: "run" as const,
		id: agentRun.workItemId,
		title: agentRun.title || germanCopy("Agent run", "Agentenlauf"),
		executor: agentRun.executor,
	};
	return (
		<li className="min-w-0" data-slot="chat-agent-run">
			<Link
				href={chatPanelTabHref(tab)}
				onClick={openInPanel(panel, tab)}
				variant="collection"
				className="w-full min-w-0 gap-2 px-2 py-1.5"
			>
				<Avatar size="sm" title={actor.name} aria-hidden="true">
					<AvatarFallback className="[&>svg]:size-3.5">
						{actor.harness ? (
							<HarnessMark harness={actor.harness} />
						) : (
							<Robot aria-hidden />
						)}
					</AvatarFallback>
				</Avatar>
				<Text
					as="span"
					role="control"
					truncate
					title={tab.title}
					className="min-w-0 flex-1"
				>
					{tab.title}
				</Text>
				<Text
					as="span"
					role="caption"
					tone="secondary"
					truncate
					title={status}
					className="max-w-[40%] shrink-0"
				>
					{status}
				</Text>
				{elapsed ? (
					<Text
						as="span"
						role="caption"
						tone="secondary"
						className="shrink-0 tabular-nums"
					>
						{elapsed}
					</Text>
				) : null}
				<CaretRight
					size={12}
					aria-hidden
					className="shrink-0 text-kumo-subtle"
				/>
			</Link>
			{children}
		</li>
	);
}
