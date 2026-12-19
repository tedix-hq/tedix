import type {
	WorkspaceBrief,
	WorkspaceMemoryChange,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import { formatDateTime } from "@/lib/time";
import { Button } from "./kumo/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";

export function WorkspaceChatBriefLearning({
	brief,
	pendingMode,
	modeError,
	onModeChange,
	send,
}: {
	brief: WorkspaceBrief;
	pendingMode: WorkspaceMemoryMode | undefined;
	modeError: boolean;
	onModeChange: (mode: WorkspaceMemoryMode) => void;
	send?: (request: string) => void;
}) {
	return (
		<section className="grid gap-2" aria-label="Workspace memory learning">
			<div className="grid gap-1">
				<span>Workspace memory learning</span>
				<Select
					value={pendingMode ?? brief.memoryMode}
					disabled={pendingMode !== undefined}
					onValueChange={(mode) => onModeChange(mode as WorkspaceMemoryMode)}
				>
					<SelectTrigger aria-label="Workspace memory learning" size="sm">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="manual">Manual</SelectItem>
						<SelectItem value="automatic">Automatic</SelectItem>
						<SelectItem value="off">Off</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<p className="text-kumo-subtle">
				{
					{
						manual: "Review proposed lessons before they enter memory.",
						automatic: `Save supported run lessons and explicit decisions from you. Automatic lessons leave recall after ${brief.memoryPolicy?.retentionDays ?? 90} days.`,
						off: "Pause new learning. Saved memory and existing decisions remain available.",
					}[brief.memoryMode]
				}
			</p>
			{brief.memoryPolicy && (
				<p className="text-kumo-subtle">
					{brief.activeLessonCount} of {brief.memoryPolicy.activeNoteLimit}{" "}
					lessons in recall.
				</p>
			)}
			{modeError && (
				<p role="alert">Could not change how this workspace learns.</p>
			)}
			<details>
				<summary>
					Memory changes in the last {brief.memoryPolicy?.digestDays ?? 7} days
				</summary>
				{brief.memoryDigest.length === 0 ? (
					<p className="text-kumo-subtle">No automatic memory changes.</p>
				) : (
					<WorkspaceMemoryChanges changes={brief.memoryDigest} send={send} />
				)}
				<p className="pt-2 text-kumo-subtle">
					In chat, use “Remember for this workspace: Topic: Decision” to save a
					decision, or “Show workspace memory from YYYY-MM-DD” to inspect a
					date.
				</p>
			</details>
			{brief.memoryLessons.length > 0 && (
				<details>
					<summary>Saved and retired lessons</summary>
					<WorkspaceMemoryChanges changes={brief.memoryLessons} send={send} />
				</details>
			)}
		</section>
	);
}

function WorkspaceMemoryChanges({
	changes,
	send,
}: {
	changes: WorkspaceMemoryChange[];
	send?: (request: string) => void;
}) {
	return (
		<ul className="grid gap-2 pt-2">
			{changes.map((change) => {
				const action = change.active ? "Undo" : "Restore";
				return (
					<li
						key={`${change.revisionId}:${change.writtenAt}`}
						className="grid gap-1 break-words rounded-lg bg-kumo-tint p-3"
					>
						<p>
							<strong>{change.topic}</strong> · {change.lesson ?? "Retired"}
						</p>
						<p className="text-kumo-subtle">
							{change.reason} {formatDateTime(change.writtenAt)} ·{" "}
							{change.active
								? "In recall"
								: change.heldBack
									? "Held back by memory policy"
									: "In history"}
						</p>
						<p className="text-kumo-subtle">Source {change.sourceId}</p>
						{send && (
							<div className="flex flex-wrap gap-2">
								<Button
									size="sm"
									variant="outline"
									onClick={() =>
										send(`Show workspace memory from ${change.sourceId}`)
									}
								>
									Inspect
								</Button>
								{change.head && (
									<Button
										size="sm"
										variant="outline"
										onClick={() =>
											send(
												`${action} workspace memory ${change.revisionId} from ${change.sourceId}`,
											)
										}
									>
										{action}
									</Button>
								)}
							</div>
						)}
					</li>
				);
			})}
		</ul>
	);
}
