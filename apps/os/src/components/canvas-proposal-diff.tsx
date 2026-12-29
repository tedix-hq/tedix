import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { useMemo, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import {
	type DiffHunk,
	type DiffLine,
	buildUnifiedDiff,
	collapseDiff,
} from "@/lib/diff/diff-model";
import { lineSegments } from "@/lib/diff/diff-segments";
import { cn } from "@/lib/utils";

/** Diff rows rendered before the reviewer asks for the rest. */
const COLLAPSED_DIFF_LINES = 120;

/** Row tone per line kind. Each carries a change bar as well as a fill, so the
 * three kinds stay apart at the low-contrast end and in a monochrome rendering;
 * the sign column below is the redundant, non-colour cue. */
const DIFF_ROW_TONE: Record<DiffLine["kind"], string> = {
	added: "border-kumo-success border-l-2 bg-kumo-success-tint",
	removed: "border-kumo-danger border-l-2 bg-kumo-danger-tint",
	context: "border-l-2 border-transparent",
};

const DIFF_ROW_SIGN: Record<DiffLine["kind"], string> = {
	added: "+",
	removed: "−",
	context: " ",
};

/** Inline word highlight: an intensified fill plus a shape cue. */
const DIFF_MARK_TONE: Record<DiffLine["kind"], string> = {
	added: "bg-kumo-success/25 underline decoration-2 underline-offset-2",
	removed: "bg-kumo-danger/25 line-through",
	context: "",
};

function DiffRow({ line }: { line: DiffLine }) {
	const segments = lineSegments(line.text, line.slices);
	return (
		<div
			className={cn(
				"flex gap-2 whitespace-pre px-2 py-px",
				DIFF_ROW_TONE[line.kind],
			)}
		>
			<span
				aria-hidden
				className="w-8 shrink-0 select-none text-right text-kumo-subtle"
			>
				{line.originalLine ?? ""}
			</span>
			<span
				aria-hidden
				className="w-8 shrink-0 select-none text-right text-kumo-subtle"
			>
				{line.modifiedLine ?? ""}
			</span>
			<span className="w-3 shrink-0 select-none">
				{DIFF_ROW_SIGN[line.kind]}
			</span>
			{/* Segments are a positional decomposition of one line and carry no
			    other identity, so the index is the key. */}
			<span className="min-w-0 break-all">
				{segments.map((segment, index) =>
					segment.changed ? (
						<mark
							key={index}
							className={cn(
								"bg-transparent text-inherit",
								DIFF_MARK_TONE[line.kind],
							)}
						>
							{segment.text}
						</mark>
					) : (
						<span key={index}>{segment.text}</span>
					),
				)}
			</span>
		</div>
	);
}

function DiffHunkBlock({ hunk }: { hunk: DiffHunk }) {
	return (
		<div>
			<div className="bg-kumo-tint px-2 py-px text-kumo-subtle">
				{`From line ${hunk.originalStart} in the saved version · line ${hunk.modifiedStart} in the suggestion`}
			</div>
			{hunk.lines.map((line, index) => (
				<DiffRow key={`${hunk.key}-${index}`} line={line} />
			))}
		</div>
	);
}

/**
 * The changed lines of one file as they are, without a fold: for a card where
 * the person decides on exactly these lines. `before` is null for a new file.
 */
export function ChangedLines({
	before,
	after,
	firstLine,
}: {
	before: string | null;
	after: string;
	/** The line of the file both texts start at. */
	firstLine: number;
}) {
	const lines = useMemo(() => {
		// The end of the last line is not a line of its own.
		const text = (value: string) => value.replace(/\n$/, "");
		if (before === null)
			return text(after)
				.split("\n")
				.map((line, index) => ({
					kind: "added" as const,
					originalLine: null,
					modifiedLine: index + 1,
					text: line,
					slices: [],
				}));
		const sameEnd = before.endsWith("\n") === after.endsWith("\n");
		const model = sameEnd
			? buildUnifiedDiff(text(before), text(after))
			: buildUnifiedDiff(before, after);
		const shift = (line: number | null) => line && line + firstLine - 1;
		return model.hunks
			.flatMap((hunk) => hunk.lines)
			.map((line) => ({
				...line,
				originalLine: shift(line.originalLine),
				modifiedLine: shift(line.modifiedLine),
			}));
	}, [before, after, firstLine]);
	return (
		<Surface
			tier="well"
			aria-label="Changed lines"
			className="max-h-80 overflow-auto font-mono type-tedix-caption"
			tabIndex={0}
		>
			{lines.map((line, index) => (
				<DiffRow key={index} line={line} />
			))}
		</Surface>
	);
}

type ProposalDiffProps = {
	/** Canonical text of the revision the proposal is pinned to. */
	baseText: string;
	/** Canonical text of the proposal's preview payload. */
	previewTextValue: string;
	/** True when the canonical document has moved past the proposal's base. */
	baseMoved: boolean;
};

/**
 * The review affordance: what this proposal would change about the canonical
 * document, not what the proposal contains. Both sides are canonicalised JSON
 * (see `canonicalJsonText`), so a reordered object is not reported as an edit.
 */
export function ProposalDiff({
	baseText,
	previewTextValue,
	baseMoved,
}: ProposalDiffProps) {
	const [expanded, setExpanded] = useState(false);
	const model = useMemo(
		() => buildUnifiedDiff(baseText, previewTextValue),
		[baseText, previewTextValue],
	);
	const collapsed = collapseDiff(
		model,
		expanded ? Number.POSITIVE_INFINITY : COLLAPSED_DIFF_LINES,
	);

	if (model.status === "unchanged") {
		return (
			<Surface className="px-3 py-2">
				<Text as="p" role="label" tone="secondary" className="m-0">
					This suggestion matches the saved version. Applying it would not
					change the content.
				</Text>
			</Surface>
		);
	}

	return (
		<div className="grid gap-1">
			<div className="flex flex-wrap items-center gap-2">
				<Badge variant="success">{`${model.additions} ${model.additions === 1 ? "line" : "lines"} added`}</Badge>
				<Badge variant="error">{`${model.deletions} ${model.deletions === 1 ? "line" : "lines"} removed`}</Badge>
				{model.approximate && (
					<Text as="span" role="label" tone="warning">
						This change is large, so the comparison may be approximate.
					</Text>
				)}
			</div>
			{baseMoved && (
				<Text as="p" role="label" tone="warning" className="m-0">
					The saved version has changed since this suggestion was made. The
					comparison shows the latest version. Ask for an updated suggestion
					before applying it.
				</Text>
			)}
			<Collapsible className="type-tedix-control">
				<CollapsibleDefaultTrigger className="group/disclosure">
					Compare changes
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent keepMounted>
					<Surface
						tier="well"
						aria-label="Proposed change"
						className="max-h-80 overflow-auto font-mono type-tedix-caption"
					>
						{collapsed.hunks.map((hunk) => (
							<DiffHunkBlock hunk={hunk} key={hunk.key} />
						))}
					</Surface>
					{collapsed.hiddenLines > 0 && (
						<Button onClick={() => setExpanded(true)} size="sm" variant="ghost">
							{`Show ${collapsed.hiddenLines} more lines`}
						</Button>
					)}
				</CollapsibleDefaultContent>
			</Collapsible>
		</div>
	);
}
