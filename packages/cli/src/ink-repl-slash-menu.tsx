/**
 * Slash-command and @file typeahead menu for the ink REPL composer: menu
 * state derived from the typed input, and the dynamic menu rows.
 */

import { Box, Text } from "ink";
import { useEffect, useMemo, useRef, useState } from "react";
import { completeInput } from "./composer";
import { THEME_HEX } from "./theme";

/** A slash command offered by the typeahead menu, with its displayed signature. */
export interface SlashCommandOption {
	argHint?: string;
	description: string;
	name: string;
	source: "home" | "interactive";
}

export interface SlashMenuItem {
	description: string;
	label: string;
	value: string;
}

export function useSlashMenu(
	inputValue: string,
	slashCommands: SlashCommandOption[] | undefined,
) {
	// Slash-command typeahead menu (open while typing "/cmd" with no space yet).
	const [menuSel, setMenuSel] = useState(0);
	// Esc closes the menu view for the CURRENT input without clearing it; any
	// further edit to the input (typing, backspace, history recall, submit)
	// clears the dismissal so the menu can reopen naturally (see the effect
	// below).
	const [menuDismissed, setMenuDismissed] = useState(false);
	const dismissNextMenuRef = useRef(false);
	const cmds = slashCommands ?? [];
	const menuPartial =
		inputValue.startsWith("/") &&
		!inputValue.includes(" ") &&
		!inputValue.includes("\n")
			? inputValue.slice(1)
			: null;
	const slashMenuItems =
		menuPartial !== null
			? cmds.filter((c) => c.name.startsWith(menuPartial)).slice(0, 8)
			: [];
	const mentionCompletions = useMemo(() => {
		const [matches] = completeInput(inputValue, []);
		return !inputValue.includes("\n") && inputValue.match(/(?:^|\s)@[^\s]*$/)
			? matches.slice(0, 8)
			: [];
	}, [inputValue]);
	const menuKind =
		slashMenuItems.length > 0
			? "slash"
			: mentionCompletions.length > 0
				? "mention"
				: null;
	const menuItems: SlashMenuItem[] =
		menuKind === "slash"
			? slashMenuItems.map((command) => ({
					description: command.description,
					label: `/${command.name}${command.argHint ? ` ${command.argHint}` : ""}`,
					value: command.name,
				}))
			: mentionCompletions.map((completion) => ({
					description: completion.endsWith("/")
						? "Browse directory"
						: "Attach file",
					label: completion,
					value: completion,
				}));
	const menuOpen = menuItems.length > 0 && !menuDismissed;
	const menuSelIdx = Math.min(menuSel, Math.max(0, menuItems.length - 1));

	useEffect(() => {
		if (dismissNextMenuRef.current) {
			dismissNextMenuRef.current = false;
			setMenuDismissed(true);
			return;
		}
		setMenuDismissed(false);
	}, [inputValue]);

	return {
		dismissNextMenuRef,
		menuItems,
		menuKind,
		menuOpen,
		menuPartial,
		menuSelIdx,
		setMenuDismissed,
		setMenuSel,
	};
}

export type SlashMenuState = ReturnType<typeof useSlashMenu>;

/** Slash-command and @file typeahead menu rows. */
export function SlashMenu({
	menuItems,
	menuRows,
	menuSelIdx,
	screenReader,
}: {
	menuItems: SlashMenuItem[];
	menuRows: number;
	menuSelIdx: number;
	screenReader: boolean;
}) {
	return (
		<Box
			flexDirection="column"
			marginLeft={2}
			height={screenReader ? undefined : menuRows}
			overflow={screenReader ? undefined : "hidden"}
			contentOffsetY={Math.max(0, menuSelIdx - menuRows + 1)}
		>
			<Box flexDirection="column" flexShrink={0}>
				{menuItems.map((c, i) => (
					<Text
						key={c.label}
						wrap="truncate"
						color={i === menuSelIdx ? THEME_HEX.accent : THEME_HEX.faint}
					>
						{`${i === menuSelIdx ? "›" : " "} ${c.label}`}
						<Text color={THEME_HEX.faint}>{`  ${c.description}`}</Text>
					</Text>
				))}
			</Box>
		</Box>
	);
}
