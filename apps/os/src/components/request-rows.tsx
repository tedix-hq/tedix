import { germanCopy } from "@/shared/os-copy-de";
import { decisionOutcome } from "@/lib/decision-outcome";
import { laneRunnerAsker } from "@tedix/api-contract/utils/lane-runner-asker";
import type { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { interactionSubject } from "@/lib/work-interaction-display";
import { useState } from "react";
import * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { sentenceCase } from "@/lib/format";
import { WORK_QUESTION_RECIPIENT_LIMIT } from "@tedix/api-contract/schemas/work-interactions";
import {
	namedWorkPrincipal,
	groupSessionQuestions,
} from "./work-operations-shared";

export const interactionRequestSchema = z.object({
	contextType: z.enum(["work_item", "case", "project"]),
	contextId: z.string().trim().min(1, "Choose what this request is about."),
	kind: z.enum(["question", "input", "handoff", "coordination"]),
	subject: z.string().trim().min(1, "Enter a subject."),
	reason: z.string().trim().max(300, "Keep the reason to one line."),
	prompt: z.string().trim().min(1, "Enter the requested input."),
	targetType: z.enum(["user", "tedi", "external_agent"]),
	targetId: z.string().trim().min(1, "Choose who should answer."),
	additionalUserIds: z.array(z.string()).max(WORK_QUESTION_RECIPIENT_LIMIT - 1),
});

/** The quiet toggle under a session's newest question. */
export function EarlierTurnsToggle({
	count,
	expanded,
	onToggle,
}: {
	count: number;
	expanded: boolean;
	onToggle: () => void;
}) {
	if (count === 0) return null;
	const label = `${count} earlier ${count === 1 ? "turn" : "turns"}`;
	return (
		<Button
			variant="ghost"
			size="xs"
			className="w-fit"
			aria-expanded={expanded}
			onClick={onToggle}
		>
			{expanded ? `Hide ${label}` : label}
		</Button>
	);
}

/** Which sessions' earlier turns are expanded, by request id of the newest. */
export function useExpandedGroups() {
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	return {
		isExpanded: (id: string) => expanded.has(id),
		toggle: (id: string) =>
			setExpanded((current) => {
				const next = new Set(current);
				if (!next.delete(id)) next.add(id);
				return next;
			}),
	};
}

export type InteractionRow = z.infer<typeof WorkInteractionInboxRowSchema>;

export function requestSender(
	{ request, askedBy }: InteractionRow,
	names: ReadonlyMap<string, string>,
) {
	return (
		laneRunnerAsker(request.metadata) ??
		(request.creatorType === "system"
			? "System"
			: (names.get(`${request.creatorType}:${request.creatorId}`) ??
				askedBy ??
				namedWorkPrincipal(request.creatorType, request.creatorId, names)))
	);
}

export function requestHref(id: string) {
	return `/work/interactions/${id}`;
}

export function CopyRequestLink({ id }: { id: string }) {
	return (
		<DropdownMenuItem
			onClick={async () => {
				if (
					await copyText(new URL(requestHref(id), window.location.origin).href)
				)
					toast.success(germanCopy("Link copied", "Link kopiert"));
				else
					toast.warning(
						germanCopy(
							"Copy it by hand; the clipboard is blocked",
							"Kopiere den Text von Hand. Die Zwischenablage ist blockiert.",
						),
					);
			}}
		>
			{germanCopy("Copy link", "Link kopieren")}
		</DropdownMenuItem>
	);
}

export function requestRowActions({ request }: InteractionRow) {
	return (
		<>
			<DropdownMenuLinkItem render={<Link href={requestHref(request.id)} />}>
				Open request
			</DropdownMenuLinkItem>
			<CopyRequestLink id={request.id} />
		</>
	);
}

export function requestRowActionsLabel({ request }: InteractionRow) {
	return `Actions for ${interactionSubject(request)}`;
}

export function RequestRowMenu({ row }: { row: InteractionRow }) {
	return (
		<RowActionsMenu label={requestRowActionsLabel(row)}>
			{requestRowActions(row)}
		</RowActionsMenu>
	);
}

export function requestRows(
	rows: InteractionRow[],
	groups: ReturnType<typeof useExpandedGroups>,
	grouped = true,
) {
	const sessionRows = grouped
		? groupSessionQuestions(rows)
		: rows.map((row) => ({ row, earlier: [] }));
	return sessionRows.flatMap(({ row, earlier }) => [
		{ row, earlierCount: earlier.length },
		...(groups.isExpanded(row.request.id)
			? earlier.map((older) => ({ row: older, earlierCount: 0 }))
			: []),
	]);
}

export function requestStatus(
	request: InteractionRow["request"],
	state: InteractionRow["effectiveState"],
	response?: Parameters<typeof decisionOutcome>[2],
) {
	return (
		<Badge variant={state === "open" ? "warning" : "outline"}>
			{decisionOutcome(request, state, response)?.label ??
				(state === "open" ? germanCopy("Open", "Offen") : sentenceCase(state))}
		</Badge>
	);
}
