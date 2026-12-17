import { GitBranch } from "@phosphor-icons/react";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Textarea } from "@/components/kumo/textarea";
import { WithTooltip } from "@/components/kumo/tooltip";
import { OperationPicker } from "./work-operations-shared";

const requestPrefix = "Start one separate background agent run on my machine";

export function BackgroundTask({
	draft,
	onPrepare,
}: {
	draft: string;
	onPrepare: (request: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const [done, setDone] = useState("");
	const [agent, setAgent] = useState("Auto");
	const [kind, setKind] = useState("Research");
	if (draft.startsWith(requestPrefix)) return null;
	return (
		<>
			<WithTooltip label="Prepare a background task">
				<Button
					type="button"
					size="icon-sm"
					variant="ghost"
					aria-label="Prepare a background task"
					onClick={() => setOpen(true)}
				>
					<GitBranch aria-hidden />
				</Button>
			</WithTooltip>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Background task</DialogTitle>
					</DialogHeader>
					<p className="text-sm text-kumo-subtle">
						Ask your agent to start a separate run. Name the project in your
						brief. Questions and results come back to this chat.
					</p>
					<div className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-kumo-tint p-3 text-sm">
						{draft}
					</div>
					<label className="grid gap-1">
						Done when
						<Textarea
							value={done}
							onChange={(event) => setDone(event.target.value)}
							maxLength={2000}
							placeholder="What should the agent deliver or verify?"
						/>
					</label>
					<div className="flex flex-wrap gap-2">
						<OperationPicker
							label="Task type"
							options={["Research", "Code changes"].map((value) => ({
								value,
								label: value,
							}))}
							value={kind}
							onSelect={setKind}
						/>
						<OperationPicker
							label="Agent"
							options={["Auto", "Codex", "Claude Code"].map((value) => ({
								value,
								label: value,
							}))}
							value={agent}
							onSelect={setAgent}
						/>
					</div>
					<Button
						type="button"
						disabled={
							!done.trim() || !draft.trim() || draft.trim().length > 10000
						}
						onClick={() => {
							onPrepare(
								[
									`${requestPrefix} (${agent === "Auto" ? "automatic routing" : agent}). ${kind === "Research" ? "Research only; do not change files." : "Implement and verify the code changes."}`,
									"Pass only this brief and completion criteria, not the conversation history. Ask if the project is unclear. Return the task link here.",
									`Brief: ${draft.trim()}`,
									`Done when: ${done.trim()}`,
								].join("\n\n"),
							);
							setOpen(false);
							setDone("");
							setKind("Research");
							setAgent("Auto");
						}}
					>
						Review in chat
					</Button>
					{draft.trim().length > 10000 ? (
						<p role="alert">Shorten the brief to 10,000 characters.</p>
					) : null}
				</DialogContent>
			</Dialog>
		</>
	);
}
