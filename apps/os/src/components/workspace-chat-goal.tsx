import { Target } from "@phosphor-icons/react";
import {
	parseWorkspaceChatCommand,
	type WorkspaceChatGoal,
	type WorkspaceChatGoalEnd,
	WORKSPACE_GOAL_TURN_LIMIT,
} from "@tedix/api-contract/schemas/workspace-chat-commands";
import { Button } from "@/components/kumo/button";
import type { ChatTurn } from "@/lib/workspace-chat-state";

export function isGoalClearCommand(text: string): boolean {
	const command = parseWorkspaceChatCommand(text);
	return command?.name === "goal" && command.argument === "clear";
}

export function isSilentGoalClear(turn: ChatTurn): boolean {
	return (
		!turn.reply &&
		turn.status !== "cancelled" &&
		turn.status !== "error" &&
		// Older clear turns recorded an empty workspace-authored reply.
		(turn.goalClear === true ||
			(turn.model === "workspace-chat" && isGoalClearCommand(turn.text)))
	);
}

/** The goal being worked toward, above the message box. */
export function WorkspaceChatGoalStrip({
	goal,
	onClear,
}: {
	goal: WorkspaceChatGoal;
	onClear?: () => void;
}) {
	return (
		<div
			className="type-tedix-caption flex min-w-0 items-center gap-2 px-1 text-kumo-subtle"
			data-testid="workspace-chat-goal"
		>
			<Target aria-hidden className="shrink-0" />
			<span className="min-w-0 flex-1 truncate" title={goal.criterion}>
				Goal · {goal.turns} of {goal.limit} turns · {goal.criterion}
			</span>
			{onClear ? (
				<Button
					type="button"
					size="xs"
					variant="ghost"
					aria-label="Clear goal"
					onClick={onClear}
				>
					Clear
				</Button>
			) : null}
		</div>
	);
}

/** Why a goal ended, under the turn it ended on. */
export function goalEndText({
	ended,
	reason,
}: {
	ended: WorkspaceChatGoalEnd;
	reason?: string;
}): string {
	switch (ended) {
		case "met":
			return "Goal met.";
		case "cleared":
			return "Goal cleared.";
		case "stopped":
			return "Goal stopped.";
		case "turn_limit":
			return `Goal stopped after ${WORKSPACE_GOAL_TURN_LIMIT} turns. Send /goal again to keep going.`;
		case "failed":
			return reason ? `Goal stopped. ${reason}` : "Goal stopped.";
	}
}
