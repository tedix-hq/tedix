import type { ReactNode } from "react";
import type {
	WorkspaceBrief,
	WorkspaceMemoryChange,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import { formatDateTime } from "@/lib/time";
import { germanCopy } from "@/shared/os-copy-de";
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
			{germanCopy(
				"In a workspace only you can open, a tedi that answers also keeps facts and decisions of its own. You can read, correct and delete them in",
				"In einem Arbeitsbereich, den nur du öffnen kannst, speichert ein antwortender Tedi auch eigene Fakten und Entscheidungen. Du kannst sie hier lesen, korrigieren und löschen:",
			)}{" "}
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
	const heading = germanCopy(
		"How this workspace learns",
		"Wie dieser Arbeitsbereich lernt",
	);
	const retention = brief.memoryPolicy?.retentionDays ?? 90;
	const digestDays = brief.memoryPolicy?.digestDays ?? 7;
	return (
		<section className="grid gap-2" aria-label={heading}>
			<div className="grid gap-1">
				<Text as="h3" role="label">
					{heading}
				</Text>
				<Select
					value={pendingMode ?? brief.memoryMode}
					disabled={pendingMode !== undefined}
					onValueChange={(mode) => onModeChange(mode as WorkspaceMemoryMode)}
				>
					<SelectTrigger aria-label={heading}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="manual">
							{germanCopy("Ask me first", "Zuerst nachfragen")}
						</SelectItem>
						<SelectItem value="automatic">
							{germanCopy("Automatically", "Automatisch")}
						</SelectItem>
						<SelectItem value="off">{germanCopy("Off", "Aus")}</SelectItem>
					</SelectContent>
				</Select>
			</div>
			<p className="text-kumo-subtle">
				{
					{
						manual: germanCopy(
							"Tedis suggest notes for this workspace. A note is used only after you approve it.",
							"Tedis schlagen Notizen für diesen Arbeitsbereich vor. Erst nach deiner Freigabe wird eine Notiz verwendet.",
						),
						automatic: germanCopy(
							`Tedis save what they learn from finished tasks and the decisions you state. A note saved this way stops being used after ${retention} days.`,
							`Tedis speichern Erkenntnisse aus abgeschlossenen Aufgaben und von dir genannte Entscheidungen. Solche Notizen werden nach ${retention} Tagen nicht mehr verwendet.`,
						),
						off: germanCopy(
							"Nothing new is remembered from this workspace’s chats. Notes already saved are still used.",
							"Aus Chats in diesem Arbeitsbereich wird nichts Neues gespeichert. Vorhandene Notizen werden weiterhin verwendet.",
						),
					}[brief.memoryMode]
				}
			</p>
			{brief.memoryMode !== "off" && (
				<TediKeepsNote>
					{germanCopy(
						"Choose Off to stop that too.",
						"Wähle „Aus“, um auch das zu deaktivieren.",
					)}
				</TediKeepsNote>
			)}
			{brief.memoryPolicy && (
				<p className="text-kumo-subtle">
					{germanCopy(
						`${brief.activeLessonCount} of ${brief.memoryPolicy.activeNoteLimit} notes in use.`,
						`${brief.activeLessonCount} von ${brief.memoryPolicy.activeNoteLimit} Notizen in Verwendung.`,
					)}
				</p>
			)}
			{modeError && (
				<p role="alert">
					{germanCopy(
						"Could not change how this workspace learns.",
						"Die Lerneinstellungen konnten nicht geändert werden.",
					)}
				</p>
			)}
			<details>
				<summary>
					{germanCopy(
						`What changed in the last ${digestDays} days`,
						`Änderungen der letzten ${digestDays} Tage`,
					)}
				</summary>
				{brief.memoryDigest.length === 0 ? (
					<p className="text-kumo-subtle">
						{germanCopy(
							"Nothing was saved or removed automatically.",
							"Es wurde nichts automatisch gespeichert oder entfernt.",
						)}
					</p>
				) : (
					<WorkspaceMemoryChanges changes={brief.memoryDigest} send={send} />
				)}
				<p className="pt-2 text-kumo-subtle">
					{germanCopy(
						"To save a decision yourself, write “Remember for this workspace: Topic: Decision” in chat.",
						"Um eine Entscheidung selbst zu speichern, schreibe im Chat: „Merke dir für diesen Arbeitsbereich: Thema: Entscheidung“.",
					)}
				</p>
			</details>
			{brief.memoryLessons.length > 0 && (
				<details>
					<summary>
						{germanCopy(
							"All notes, including ones no longer used",
							"Alle Notizen, auch nicht mehr verwendete",
						)}
					</summary>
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
							{change.lesson ??
								germanCopy("No longer used", "Nicht mehr verwendet")}
						</p>
						<p className="text-kumo-subtle">
							{change.reason} {formatDateTime(change.writtenAt)} ·{" "}
							{change.active
								? germanCopy("In use", "In Verwendung")
								: change.heldBack
									? germanCopy(
											"Not used: blocked by a memory rule",
											"Wird wegen einer Speicherregel nicht verwendet",
										)
									: germanCopy("No longer used", "Nicht mehr verwendet")}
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
									{germanCopy("Show where this came from", "Quelle anzeigen")}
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
										{change.active
											? germanCopy("Undo", "Rückgängig machen")
											: germanCopy("Use again", "Wieder verwenden")}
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
