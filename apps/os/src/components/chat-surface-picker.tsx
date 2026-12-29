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
import type {
	ChatPanel,
	ChatPanelItems,
	ChatPanelTab,
} from "./chat-panel-context";

export function ChatSurfacePicker({
	visible = false,
	menu = false,
	personal,
	browser,
	sideChat,
	panel,
	items,
}: {
	visible?: boolean;
	menu?: boolean;
	personal: boolean;
	browser?: () => void;
	sideChat?: () => void;
	panel: ChatPanel | null;
	items?: ChatPanelItems;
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
		},
		{ label: "Terminal", key: "T", icon: TerminalWindow },
		{
			label: "Files",
			key: "F",
			icon: Files,
			available: !!panel && files.length > 0,
			expand: true,
		},
		{
			label: "Diff",
			key: "D",
			icon: GitDiff,
			available: !!panel && runs.length > 0,
			expand: true,
		},
		{ label: "Pull request", key: "P", icon: GitPullRequest },
		{
			label: "Linked items",
			key: "L",
			icon: Link,
			available: !!panel && !!(runs.length + files.length),
			expand: true,
		},
		{ label: "Device", key: "M", icon: DeviceMobile },
		{
			label: "Subagents",
			key: "A",
			icon: Robot,
			available: !!panel && runs.length > 0,
			expand: true,
		},
		{
			label: "Side chat",
			key: "S",
			icon: ChatCircleDots,
			available: !!sideChat,
			action: sideChat,
		},
	];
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
	const targets: ChatPanelTab[] = [];
	if (expanded === "F" || expanded === "L")
		for (const file of [...files].reverse())
			targets.push({ kind: "file", ...file });
	if (["A", "L", "D"].includes(expanded))
		for (const run of [...runs].reverse()) {
			const id = run.workItemId,
				title = run.title || "Agent run";
			targets.push(
				expanded === "D"
					? { kind: "changes", id, title }
					: { kind: "run", id, title, executor: run.executor },
			);
		}
	const content = (
		<>
			{choices.map(({ label, key, icon: Icon, available, expand, action }) => {
				const props = {
					"data-choice": key,
					disabled: !available,
					"aria-label": label,
					"aria-expanded": expand ? expanded === key : undefined,
					onClick: expand
						? () => setExpanded(expanded === key ? "" : key)
						: action,
				};
				const body = (
					<>
						<Icon aria-hidden />
						<span className="flex-1 text-left">{label}</span>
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
								className="w-full justify-start gap-2"
							>
								{body}
							</Button>
						)}
						{key === "B" && personal ? (
							<div hidden={expanded !== "B"}>
								{["default", "private"].map((mode) => {
									const name =
										mode === "default" ? "Default (saved sign-ins)" : "Private";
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
						{expanded === key
							? targets.map((tab) => {
									const open = () => panel?.open(tab);
									const name = (
										<span className="truncate">{tab.title || "File"}</span>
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
			})}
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
				aria-label="Open a surface"
				tabIndex={0}
				onKeyDownCapture={shortcut}
				className="m-auto w-full max-w-80"
			>
				<div className="mb-3 text-center">
					<Text role="body">Open a surface</Text>
				</div>
				{content}
			</div>
		</div>
	);
}
