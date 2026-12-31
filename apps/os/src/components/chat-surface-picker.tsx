import {
	CaretDown,
	ChatCircleDots,
	Files,
	GitDiff,
	GitPullRequest,
	Globe,
	Link,
	Robot,
	DeviceMobile,
	TerminalWindow,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/kumo/button";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import type { ChatPanelConnections } from "./chat-panel-connections";
import { computer } from "@/lib/this-computer";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { germanCopy } from "@/shared/os-copy-de";
import type {
	ChatPanel,
	ChatPanelItems,
	ChatPanelTab,
} from "./chat-panel-context";
import { useChatFileTitle } from "./use-chat-file-title";

function FileLabel({ tab }: { tab: Extract<ChatPanelTab, { kind: "file" }> }) {
	return (
		<span className="truncate">
			{useChatFileTitle(tab) || germanCopy("File", "Datei")}
		</span>
	);
}

export function ChatSurfacePicker({
	visible = false,
	menu = false,
	personal,
	browser,
	sideChat,
	panel,
	items,
	connections,
	pullRequests = false,
	started = true,
}: {
	visible?: boolean;
	menu?: boolean;
	personal: boolean;
	browser?: () => void;
	sideChat?: () => void;
	panel: ChatPanel | null;
	items?: ChatPanelItems;
	connections?: ChatPanelConnections;
	pullRequests?: boolean;
	/** False in a new chat, before its first message. */
	started?: boolean;
}) {
	const group = useRef<HTMLDivElement>(null);
	const wasVisible = useRef(visible);
	useEffect(() => {
		if (visible && !wasVisible.current) group.current?.focus();
		wasVisible.current = visible;
	}, [visible]);
	const [expanded, setExpanded] = useState("");
	const runs = items?.runs ?? [];
	const files = items?.files ?? [];
	const choices = [
		{
			label: "Browser",
			key: "B",
			icon: Globe,
			available: personal || !!browser,
			expand: personal,
			action: browser,
			reason: germanCopy(
				"Tedi’s cloud browser appears here when it opens a page.",
				"Hier erscheint der Cloud-Browser von Tedi, sobald Tedi eine Seite öffnet.",
			),
		},
		{
			label: "Terminal",
			key: "T",
			icon: TerminalWindow,
			available: !!panel && Boolean(connections?.terminals.length),
			expand: true,
			reason:
				connections?.terminalReason ??
				germanCopy(
					"Needs a computer linked by you.",
					"Verknüpfe zuerst einen eigenen Computer.",
				),
		},
		{
			label: germanCopy("Files", "Dateien"),
			key: "F",
			icon: Files,
			available: !!panel && files.length > 0,
			expand: true,
			reason: germanCopy(
				"Files made or linked in this chat appear here.",
				"Hier erscheinen Dateien, die in diesem Chat erstellt oder verknüpft wurden.",
			),
		},
		{
			label: germanCopy("Diff", "Änderungen"),
			key: "D",
			icon: GitDiff,
			available: !!panel && runs.length > 0,
			expand: true,
			reason: germanCopy(
				"Changes appear here after an agent works on code for this chat.",
				"Hier erscheinen Änderungen, sobald ein Agent in diesem Chat Code bearbeitet.",
			),
		},
		{
			label: germanCopy("Pull request", "Pull Request"),
			key: "P",
			icon: GitPullRequest,
			available:
				!!panel && pullRequests && Boolean(connections?.requests.length),
			expand: true,
			reason: !pullRequests
				? personal
					? germanCopy(
							`Update the Tedix app on this ${computer} to open pull requests here.`,
							`Aktualisiere Tedix auf diesem ${computer}, um hier Pull Requests zu öffnen.`,
						)
					: germanCopy(
							"Pull requests open in the Tedix desktop app.",
							"Pull Requests werden in Tedix Desktop geöffnet.",
						)
				: (connections?.pullRequestReason ??
					germanCopy(
						"Link a GitHub repository and pull request.",
						"Verknüpfe ein GitHub-Repository und einen Pull Request.",
					)),
		},
		{
			label: germanCopy("Linked items", "Verknüpfte Elemente"),
			key: "L",
			icon: Link,
			available: !!panel && !!(runs.length + files.length),
			expand: true,
			reason: germanCopy(
				"Files and agent runs from this chat appear here.",
				"Hier erscheinen Dateien und Agentenläufe aus diesem Chat.",
			),
		},
		{
			label: germanCopy("Device", "Gerät"),
			key: "M",
			icon: DeviceMobile,
			available: !!panel && Boolean(connections?.devices.length),
			expand: true,
			reason:
				connections?.deviceReason ??
				germanCopy(
					"Needs a linked computer.",
					"Ein verknüpfter Computer ist erforderlich.",
				),
		},
		{
			label: germanCopy("Subagents", "Unteragenten"),
			key: "A",
			icon: Robot,
			available: !!panel && runs.some((run) => run.delegated),
			action: () =>
				panel?.open({ kind: "subagents", id: "subagents", title: "Subagents" }),
			reason: germanCopy(
				"Agents started from this chat appear here.",
				"Hier erscheinen Agenten, die aus diesem Chat gestartet wurden.",
			),
		},
		{
			label: germanCopy("Side chat", "Nebenchat"),
			key: "S",
			icon: ChatCircleDots,
			available: !!sideChat,
			action: sideChat,
			reason: germanCopy(
				"Not available in this chat.",
				"In diesem Chat nicht verfügbar.",
			),
		},
	];
	const ready = choices.filter((choice) => choice.available);
	const waiting = choices.filter((choice) => !choice.available);
	function shortcut(event: KeyboardEvent) {
		if (
			event.altKey ||
			event.metaKey ||
			event.ctrlKey ||
			event.repeat ||
			event.nativeEvent.isComposing
		)
			return;
		const choice = choices.find(
			(c) => c.available && c.key === event.key.toUpperCase(),
		);
		if (!choice) return;
		const row = event.currentTarget.querySelector<HTMLElement>(
			'[data-choice="' + choice.key + '"]',
		);
		if (!row) return;
		event.preventDefault();
		event.stopPropagation();
		row.focus();
		row.click();
	}
	function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
		const { key, currentTarget, target } = event;
		if (
			(key !== "ArrowDown" && key !== "ArrowUp") ||
			event.altKey ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.nativeEvent.isComposing
		)
			return;
		const rows = Array.from(
			currentTarget.querySelectorAll<HTMLButtonElement>("button[data-choice]"),
		).filter((row) => !row.disabled);
		const index = rows.findIndex((row) => row === target);
		if (!rows.length || (target !== currentTarget && index === -1)) return;
		const next =
			key === "ArrowDown"
				? (index + 1) % rows.length
				: (index <= 0 ? rows.length : index) - 1;
		event.preventDefault();
		event.stopPropagation();
		rows[next]?.focus();
	}
	const targets: ChatPanelTab[] = [];
	if (expanded === "T" || expanded === "M") {
		const kind = expanded === "T" ? "terminal" : "device";
		const machines =
			kind === "terminal" ? connections?.terminals : connections?.devices;
		for (const machine of machines ?? [])
			if (machine.device)
				targets.push({
					kind,
					id: machine.device.deviceId,
					title: sanitizeUntrustedText(machine.machineName),
				});
	}
	if (expanded === "F" || expanded === "L")
		for (const file of [...files].reverse())
			targets.push({ kind: "file", ...file });
	if (expanded === "L" || expanded === "D")
		for (const run of [...runs].reverse()) {
			const id = run.workItemId,
				title = run.title || germanCopy("Agent run", "Agentenlauf");
			targets.push(
				expanded === "D"
					? { kind: "changes", id, title }
					: { kind: "run", id, title, executor: run.executor },
			);
		}
	const rows = (listed: typeof choices) =>
		listed.map(
			({ label, key, icon: Icon, available, expand, action, reason: why }) => {
				// One line above the list says it for all of them in a new chat.
				const reason = started ? why : undefined;
				const props = {
					"data-choice": key,
					disabled: !available,
					"aria-label": label,
					"aria-description": available ? undefined : reason,
					"aria-expanded": expand ? expanded === key : undefined,
					onClick: expand
						? () => setExpanded(expanded === key ? "" : key)
						: action,
				};
				const body = (
					<>
						<Icon aria-hidden />
						<span className="min-w-0 flex-1 text-left">
							{label}
							{!available && reason ? (
								<span className="block whitespace-normal text-kumo-subtle type-tedix-caption">
									{reason}
								</span>
							) : null}
						</span>
						{expand && available ? (
							<CaretDown
								aria-hidden
								className={expanded === key ? "rotate-180" : ""}
							/>
						) : null}
						<kbd
							aria-hidden
							className="rounded bg-kumo-tint px-1.5 type-tedix-caption text-kumo-subtle"
						>
							{key}
						</kbd>
					</>
				);
				return (
					<div key={key}>
						{menu ? (
							<DropdownMenuItem {...props} closeOnClick={!expand}>
								{body}
							</DropdownMenuItem>
						) : (
							<Button
								{...props}
								variant="ghost"
								className="h-auto min-h-8 w-full justify-start gap-2 py-1"
							>
								{body}
							</Button>
						)}
						{key === "B" && personal ? (
							<div hidden={expanded !== "B"}>
								{["default", "private"].map((mode) => {
									const name =
										mode === "default"
											? germanCopy(
													"Default (saved sign-ins)",
													"Standard (gespeicherte Anmeldungen)",
												)
											: germanCopy("Private", "Privat");
									return menu ? (
										<DropdownMenuItem
											key={mode}
											data-tedix-person-browser-action={mode}
										>
											{name}
										</DropdownMenuItem>
									) : (
										<Button
											key={mode}
											variant="ghost"
											className="w-full justify-start pl-8"
											data-tedix-person-browser-action={mode}
										>
											{name}
										</Button>
									);
								})}
							</div>
						) : null}
						{key === "P" && expanded === key && available
							? connections?.requests.map(({ path, title }) =>
									menu ? (
										<DropdownMenuItem
											key={path}
											data-tedix-person-browser-action={`pull-request:${path}`}
										>
											{title}
										</DropdownMenuItem>
									) : (
										<Button
											key={path}
											variant="ghost"
											className="w-full justify-start pl-8"
											data-tedix-person-browser-action={`pull-request:${path}`}
										>
											{title}
										</Button>
									),
								)
							: null}
						{expanded === key && available
							? targets.map((tab) => {
									const open = () => panel?.open(tab);
									const name =
										tab.kind === "file" ? (
											<FileLabel tab={tab} />
										) : (
											<span className="truncate">{tab.title}</span>
										);
									return menu ? (
										<DropdownMenuItem key={tab.kind + tab.id} onClick={open}>
											{name}
										</DropdownMenuItem>
									) : (
										<Button
											key={tab.kind + tab.id}
											variant="ghost"
											className="w-full justify-start pl-8"
											onClick={open}
										>
											{name}
										</Button>
									);
								})
							: null}
					</div>
				);
			},
		);
	const content = (
		<>
			{rows(ready)}
			{waiting.length > 0 ? (
				<div className="px-2 pt-3 pb-1 type-tedix-caption text-kumo-subtle">
					{started
						? germanCopy(
								"Not ready in this chat yet",
								"In diesem Chat noch nicht verfügbar",
							)
						: germanCopy(
								"Send your first message to use these",
								"Sende zuerst eine Nachricht",
							)}
				</div>
			) : null}
			{rows(waiting)}
		</>
	);
	if (menu)
		return (
			<div className="min-w-48" onKeyDownCapture={shortcut}>
				{content}
			</div>
		);
	return (
		<div className="flex min-h-0 flex-1 overflow-auto p-4">
			<div
				ref={group}
				role="group"
				aria-label={germanCopy(
					"Open beside this chat",
					"Neben diesem Chat öffnen",
				)}
				tabIndex={0}
				onKeyDownCapture={shortcut}
				onKeyDown={moveFocus}
				className="m-auto w-full max-w-80"
			>
				<div className="mb-3 text-center">
					<Text role="body">
						{germanCopy("Open beside this chat", "Neben diesem Chat öffnen")}
					</Text>
				</div>
				{content}
			</div>
		</div>
	);
}
