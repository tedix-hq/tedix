import { GitBranch } from "@phosphor-icons/react";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { APPROVAL_MODE_TEXT } from "@tedix/api-contract/utils/approval-holds";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
	StartWorkspaceRunSchema,
	type StartWorkspaceRun,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import { workspaceWorkOfferProjectsQueryOptions } from "@/lib/query-options/workspaces";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { WithTooltip } from "@/components/kumo/tooltip";
import { OperationPicker } from "@/components/operation-picker-on-demand";

export function BackgroundTask({
	draft,
	mode,
	workspaceId,
	onStart,
}: {
	draft: string;
	mode?: ApprovalMode;
	workspaceId: string;
	onStart: (task: StartWorkspaceRun) => boolean;
}) {
	const [open, setOpen] = useState(false);
	const [done, setDone] = useState("");
	const [agent, setAgent] = useState("any-local");
	const [kind, setKind] = useState("research");
	const [project, setProject] = useState<string | null>(null);
	const projects = useQuery({
		...workspaceWorkOfferProjectsQueryOptions(workspaceId, true),
		enabled: open,
	});
	const options = (projects.data?.items ?? []).map(({ id, name }) => ({
		value: id,
		label: name,
	}));
	const projectId =
		project ?? (options.length === 1 ? options[0]?.value : undefined);
	const task = StartWorkspaceRunSchema.safeParse({
		title: draft.trim().split("\n", 1)[0]?.slice(0, 120),
		brief: draft,
		doneWhen: done,
		executor: agent,
		changesCode: kind === "coding",
		requiresRepository: kind === "repository",
		projectId,
	});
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
					<Text role="body" tone="secondary">
						Use one outcome per task. Choose the lead project for this run;
						questions and results come back to this chat. You can start another
						task here for a different project.
					</Text>
					{mode && (
						<Text role="body" tone="secondary">
							Background task mode: {APPROVAL_MODE_TEXT[mode].label}. Project
							permissions and required approvals still apply.
						</Text>
					)}
					<div className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-kumo-tint p-3 type-tedix-body">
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
							options={[
								{ value: "research", label: "Research" },
								{ value: "repository", label: "Research in repository" },
								{ value: "coding", label: "Code changes" },
							]}
							value={kind}
							onSelect={setKind}
						/>
						<OperationPicker
							label="Agent"
							options={[
								{ value: "any-local", label: "Auto" },
								{ value: "codex", label: "Codex" },
								{ value: "claude-code", label: "Claude Code" },
							]}
							value={agent}
							onSelect={setAgent}
						/>
					</div>
					{options.length ? (
						<OperationPicker
							label="Choose lead project"
							options={options}
							value={projectId ?? ""}
							onSelect={setProject}
						/>
					) : projects.isError ? (
						<Button type="button" onClick={() => void projects.refetch()}>
							Retry loading projects
						</Button>
					) : (
						<p role="status">
							{projects.isPending
								? "Loading projects…"
								: "You do not have a project where you can start a task from this workspace."}
						</p>
					)}
					<Button
						type="button"
						disabled={
							mode === "read_only" ||
							!task.success ||
							!options.some(({ value }) => value === projectId)
						}
						onClick={() => {
							if (task.success && onStart(task.data)) {
								setOpen(false);
								setDone("");
								setProject(null);
							}
						}}
					>
						Start background task
					</Button>
					{draft.trim().length > 10000 ? (
						<p role="alert">Shorten the brief to 10,000 characters.</p>
					) : null}
				</DialogContent>
			</Dialog>
		</>
	);
}
