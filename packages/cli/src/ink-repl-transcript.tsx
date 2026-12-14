/**
 * Committed transcript rendering for the ink REPL: the banner, raw command
 * output and Claude-Code-style conversational turns written once to
 * scrollback through ink's <Static>.
 */

import { Box, Text } from "ink";
import type { TranscriptItem } from "./ink-repl-types";
import { THEME_HEX } from "./theme";

/**
 * Per-speaker turn marker + role colors (Claude-Code-style ● / › markers).
 * The default speakers ("you", "kernel") render label-FREE, Claude-Code
 * style — the marker + body color carry the role; a name would be noise.
 * Speakers that carry real information keep a label: tedi names ("CTO") say
 * WHICH worker answered, and error/system flag non-conversational lines.
 * `bodyColor` differentiates roles: the operator's own words are context, not
 * content, so "you" bodies render muted.
 */
const TURN_STYLES: Record<
	string,
	{ marker: string; color: string; label: string | null; bodyColor?: string }
> = {
	you: {
		marker: "›",
		color: THEME_HEX.muted,
		label: null,
		bodyColor: THEME_HEX.muted,
	},
	kernel: { marker: "●", color: THEME_HEX.accent, label: null },
	error: { marker: "●", color: THEME_HEX.danger, label: "Error" },
	system: {
		marker: "●",
		color: THEME_HEX.faint,
		label: null,
		bodyColor: THEME_HEX.faint,
	},
	handoff: {
		marker: "●",
		color: THEME_HEX.faint,
		label: null,
		bodyColor: THEME_HEX.faint,
	},
};

function turnStyle(speaker: string): {
	marker: string;
	color: string;
	label: string | null;
	bodyColor?: string;
} {
	// Unknown speakers are tedi names → a warm ● with the name as the label.
	return (
		TURN_STYLES[speaker] ?? {
			marker: "●",
			color: THEME_HEX.warn,
			label: speaker,
		}
	);
}

/**
 * A committed conversational turn, Claude-Code style: the body's FIRST line
 * shares the marker line (`› what can you do?` / `● Here's what…`), with
 * continuation lines indented 2 spaces so the markers form a clean gutter.
 * Labeled speakers (tedi names, Error) keep the label inline before the body.
 */
function CommittedTurn({ item }: { item: TranscriptItem }) {
	const s = turnStyle(item.speaker);
	// Label-free speakers put the first NON-BLANK body line on the marker row
	// (captured console output routinely leads with a blank line, which would
	// otherwise render a lonely "●" with the answer below it).
	const firstIdx =
		s.label === null
			? item.lines.findIndex((line) => line.trim().length > 0)
			: -1;
	const first = firstIdx >= 0 ? (item.lines[firstIdx] ?? "") : "";
	const rest = firstIdx >= 0 ? item.lines.slice(firstIdx + 1) : item.lines;
	return (
		<>
			<Text>
				<Text color={s.color}>
					{s.marker}
					{s.label ? <Text bold>{` ${s.label}`}</Text> : null}
				</Text>
				{s.label ? null : (
					<Text {...(s.bodyColor ? { color: s.bodyColor } : {})}>
						{` ${first}`}
					</Text>
				)}
			</Text>
			<Box flexDirection="column" marginLeft={2}>
				{rest.map((line, i) => (
					<Text
						key={`${item.id}-${i}`}
						{...(s.bodyColor ? { color: s.bodyColor } : {})}
					>
						{line}
					</Text>
				))}
			</Box>
		</>
	);
}

/**
 * One <Static> transcript entry. marginTop gives one blank line between
 * committed turns (Static items are laid out through Yoga like any Box, so
 * margins render as blank lines in scrollback); the banner stays flush at the
 * top.
 */
export function TranscriptEntry({
	item,
	previousSpeaker,
	screenReader,
}: {
	item: TranscriptItem;
	previousSpeaker: string | undefined;
	screenReader: boolean;
}) {
	return (
		<Box
			flexDirection="column"
			marginTop={
				item.speaker === "banner" ||
				(item.speaker === "output" && previousSpeaker === "output")
					? 0
					: 1
			}
		>
			{item.speaker === "banner" ? (
				item.lines.map((line, i) => (
					<Text
						key={`${item.id}-${i}`}
						wrap="truncate"
						aria-label={screenReader ? line : undefined}
					>
						{line}
					</Text>
				))
			) : item.speaker === "output" ? (
				item.lines.map((line, i) => <Text key={`${item.id}-${i}`}>{line}</Text>)
			) : (
				<CommittedTurn item={item} />
			)}
		</Box>
	);
}
