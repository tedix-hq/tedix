import type { ReactNode } from "react";
import type {
	WorkspaceBrief,
	WorkspaceMemoryChange,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import { formatDateTime } from "@/lib/time";
import { Button } from "./kumo/button";
import { Link } from "./kumo/link";
import { Text } from "./kumo/text";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "./kumo/select";

/** What a tedi keeps for itself, beside the workspace's own notes. */
export function TediKeepsNote({ children }: { children?: ReactNode }) {
	return (
		<p className="text-kumo-subtle">
			In a workspace only you can open, a tedi that answers also keeps facts and
			decisions of its own. You can read, correct and delete them in{" "}
			<Link variant="prose" href="/brain">
				Brain
			</Link>
			. {children}
		</p>
	);
}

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
		<section className="grid gap-2" aria-label="How this workspace learns">
			<div className="grid gap-1">
				<Text as="h3" role="label">
					How this workspace learns
				</Text>
				<Select
					value={pendingMode ?? brief.memoryMode}
					disabled={pendingMode !== undefined}
					onValueChange={(mode) => onModeChange(mode as WorkspaceMemoryMode)}
				>
					<SelectTrigger aria-label="How this workspace learns">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="manual">Ask me first</SelectItem>
						<SelectItem value="automatic">Automatically</SelectItem>
						<SelectItem value="off">Off</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<p className="text-kumo-subtle">
				{
					{
						manual:
							"Tedis suggest notes for this workspace. A note is used only after you approve it.",
						automatic: `Tedis save what they learn from finished tasks and the decisions you state. A note saved this way stops being used after ${brief.memoryPolicy?.retentionDays ?? 90} days.`,
						off: "Nothing new is remembered from this workspace’s chats. Notes already saved are still used.",
					}[brief.memoryMode]
				}
			</p>
			{brief.memoryMode !== "off" && (
				<TediKeepsNote>Choose Off to stop that too.</TediKeepsNote>
			)}
			{brief.memoryPolicy && (
				<p className="text-kumo-subtle">
					{brief.activeLessonCount} of {brief.memoryPolicy.activeNoteLimit}{" "}
					notes in use.
				</p>
			)}
			{modeError && (
				<p role="alert">Could not change how this workspace learns.</p>
			)}
			<details>
				<summary>
					What changed in the last {brief.memoryPolicy?.digestDays ?? 7} days
				</summary>
				{brief.memoryDigest.length === 0 ? (
					<p className="text-kumo-subtle">
						Nothing was saved or removed automatically.
					</p>
				) : (
					<WorkspaceMemoryChanges changes={brief.memoryDigest} send={send} />
				)}
				<p className="pt-2 text-kumo-subtle">
					To save a decision yourself, write “Remember for this workspace:
					Topic: Decision” in chat.
				</p>
			</details>
			{brief.memoryLessons.length > 0 && (
				<details>
					<summary>All notes, including ones no longer used</summary>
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
							<strong>{change.topic}</strong> ·{" "}
							{change.lesson ?? "No longer used"}
						</p>
						<p className="text-kumo-subtle">
							{change.reason} {formatDateTime(change.writtenAt)} ·{" "}
							{change.active
								? "In use"
								: change.heldBack
									? "Not used: blocked by a memory rule"
									: "No longer used"}
						</p>
						{send && (
							<div className="flex flex-wrap gap-2">
								<Button
									size="sm"
									variant="outline"
									onClick={() =>
										send(`Show workspace memory from ${change.sourceId}`)
									}
								>
									Show where this came from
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
										{change.active ? "Undo" : "Use again"}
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
