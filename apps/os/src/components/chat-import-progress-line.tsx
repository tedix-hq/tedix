import { X } from "@phosphor-icons/react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { Button } from "@/components/kumo/button";
import { Progress } from "@/components/kumo/progress";
import { Text } from "@/components/kumo/text";
import {
	chatImportTally,
	conversationCount,
	resetChatImport,
	setChatImport,
	useChatImport,
} from "@/lib/chat-import-store";
import { formatCount } from "@/lib/format";

/** The way back to an import from any page, while it runs and after it ends. */
export function ChatImportProgressLine() {
	const { batch } = useChatImport();
	const navigate = useNavigate();
	const onChat = useRouterState({
		select: (state) => state.location.pathname === "/chat",
	});
	if (!batch) return null;
	const { rows, outcomes, running, stopped } = batch;
	const tally = chatImportTally(batch);

	function show() {
		setChatImport({ show: true });
		if (!onChat) void navigate({ to: "/chat" });
	}

	return (
		<section
			aria-label="Conversation import"
			className="shrink-0 border-b border-kumo-hairline bg-kumo-base px-4 py-1.5"
		>
			<div className="flex items-center gap-2">
				<div className="min-w-0 flex-1" role={running ? undefined : "status"}>
					<Text role="caption">
						{running
							? `Importing ${formatCount(outcomes.size)} of ${conversationCount(rows.length)}. Keep this tab open.`
							: `${stopped ? "Import stopped" : "Import finished"}: ${formatCount(tally.imported)} imported, ${formatCount(tally.existing + tally.updated)} already there, ${formatCount(tally.failed)} failed${tally.notStarted ? `, ${formatCount(tally.notStarted)} not started` : ""}`}
					</Text>
				</div>
				<Button size="sm" variant="ghost" onClick={show}>
					{running ? "Show" : "See results"}
				</Button>
				{running ? null : (
					<Button
						size="icon-sm"
						variant="ghost"
						aria-label="Dismiss import results"
						onClick={resetChatImport}
					>
						<X aria-hidden />
					</Button>
				)}
			</div>
			{running ? (
				<Progress
					aria-label="Import progress"
					value={outcomes.size}
					max={rows.length}
				/>
			) : null}
		</section>
	);
}
