import { Fragment, useMemo, useState } from "react";
import type {
	DocumentContent,
	SheetContent,
} from "@tedix/api-contract/schemas/os-output-content";
import { sheetChanges } from "@tedix/api-contract/utils/sheet-changes";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { SheetChangeList } from "@/components/sheet-change-list";
import {
	type SheetVersionRecovery,
	sheetVersionRecoveries,
} from "@/lib/sheet-version-recovery";
import {
	compareDocuments,
	describeVersionChanges,
	type DocumentVersionChange,
} from "@/lib/version-changes";

function UnchangedBlocks({
	blocks,
	afterChange,
	beforeChange,
}: {
	blocks: string[];
	afterChange: boolean;
	beforeChange: boolean;
}) {
	const [unfolded, setUnfolded] = useState(false);
	const start = afterChange ? 1 : 0;
	const end = blocks.length - (beforeChange ? 1 : 0);
	const hidden = end - start;
	const showBlock = (text: string, index: number) => (
		<li
			key={index}
			className="whitespace-pre-wrap wrap-anywhere py-1 text-kumo-subtle"
		>
			{text}
		</li>
	);
	if (unfolded || hidden < 2) return blocks.map(showBlock);
	return (
		<>
			{afterChange && showBlock(blocks[0]!, 0)}
			<li>
				<Button size="sm" variant="ghost" onClick={() => setUnfolded(true)}>
					Show {hidden} unchanged blocks
				</Button>
			</li>
			{beforeChange && showBlock(blocks.at(-1)!, end)}
		</>
	);
}

export function VersionChangeText({
	part,
	removed = "Removed by restoring",
	added = "Added by restoring",
}: {
	part: DocumentVersionChange;
	removed?: string;
	added?: string;
}) {
	const { inline } = part;
	if (inline) {
		const [current = ""] = part.current;
		const [earlier = ""] = part.earlier;
		let cursor = 0;
		return (
			<p className="whitespace-pre-wrap wrap-anywhere">
				{inline.original.map(({ from, to }, index) => {
					const unchanged = current.slice(cursor, from);
					cursor = to;
					const replacement = inline.modified[index]!;
					return (
						<Fragment key={index}>
							{unchanged}
							{from < to && (
								<>
									<span className="sr-only">{removed}: </span>
									<del className="bg-kumo-danger-tint">
										{current.slice(from, to)}
									</del>
								</>
							)}
							{replacement.from < replacement.to && (
								<>
									<span className="sr-only">{added}: </span>
									<ins
										className={`bg-kumo-success-tint ${from < to ? "ml-1" : ""}`}
									>
										{earlier.slice(replacement.from, replacement.to)}
									</ins>
								</>
							)}
						</Fragment>
					);
				})}
				{current.slice(cursor)}
			</p>
		);
	}
	if (part.current.length === 1 && part.current[0] === part.earlier[0])
		return (
			<p className="whitespace-pre-wrap wrap-anywhere">
				Block details changed: {part.current[0]}
			</p>
		);
	return (
		<div className="grid gap-1 whitespace-pre-wrap wrap-anywhere">
			{part.current.map((text, index) => (
				<p key={index} className="rounded bg-kumo-danger-tint px-2 py-1">
					<span className="font-medium">− {removed}: </span>
					<del>{text}</del>
				</p>
			))}
			{part.earlier.map((text, index) => (
				<p key={index} className="rounded bg-kumo-success-tint px-2 py-1">
					<span className="font-medium">+ {added}: </span>
					<ins>{text}</ins>
				</p>
			))}
		</div>
	);
}

export function DocumentComparison({
	original,
	returned,
}: {
	original: DocumentContent;
	returned: DocumentContent;
}) {
	const changes = useMemo(
		() => compareDocuments(original, returned),
		[original, returned],
	);
	if (changes.kind !== "document")
		return (
			<Text as="p" role="body" tone="secondary">
				{changes.kind === "summary"
					? changes.sentences.join(" ")
					: "No differences found."}
			</Text>
		);
	const entries = changes.parts.flatMap<{
		label: string;
		part: DocumentVersionChange;
	}>((part) =>
		part.cells
			? part.cells.map((cell) => ({
					label: `Table ${cell.table}, row ${cell.row}, column ${cell.column}`,
					part: {
						...part,
						current: [cell.before || "(Empty)"],
						earlier: [cell.after || "(Empty)"],
						inline: null,
					},
				}))
			: [{ label: "Document text", part }],
	);
	return (
		<section aria-label="Document comparison" className="grid min-w-0 gap-2">
			<Text as="h3" role="section" weight="semibold">
				{entries.length} {entries.length === 1 ? "change" : "changes"}
			</Text>
			<Text as="p" role="label" tone="secondary">
				Struck-through text is from the original. Underlined text is from the
				returned copy.
			</Text>
			<ol className="divide-y divide-kumo-hairline">
				{entries.map(({ label, part }, index) => (
					<li key={index} className="grid min-w-0 gap-1 py-2 type-tedix-body">
						<Text as="p" role="label" weight="semibold">
							{index + 1}. {label}
						</Text>
						<VersionChangeText
							part={part}
							removed="Original"
							added="Returned"
						/>
					</li>
				))}
			</ol>
		</section>
	);
}

/** What the person who saved a sheet version changed in it, cell by cell. */
export function SheetVersionEdit({
	before,
	after,
}: {
	before: SheetContent;
	after: SheetContent;
}) {
	const changes = useMemo(() => sheetChanges(before, after), [before, after]);
	return (
		<section data-version-edit aria-label="Changed in this version">
			<Text as="h3" role="body" className="font-medium">
				Changed in this version
			</Text>
			{changes.length ? (
				<SheetChangeList changes={changes} className="max-h-60 overflow-auto" />
			) : (
				<Text as="p" role="label" tone="secondary">
					No cells changed.
				</Text>
			)}
		</section>
	);
}

/**
 * What restoring would change: the current version against this one. Marked
 * with words and symbols as well as colour.
 */
export default function VersionChanges({
	current,
	earlier,
	following,
	onRestorePart,
	onRecoverSheet,
	onReview,
}: {
	current: Parameters<typeof describeVersionChanges>[0];
	earlier: Parameters<typeof describeVersionChanges>[1];
	following?: Parameters<typeof describeVersionChanges>[1];
	onRestorePart: (part: DocumentVersionChange) => void;
	onRecoverSheet?: (part: SheetVersionRecovery) => void;
	onReview?: (parts: DocumentVersionChange[]) => void;
}) {
	const changes = useMemo(
		() => describeVersionChanges(current, earlier),
		[current, earlier],
	);
	const recoveries = useMemo(
		() =>
			current.kind === "sheet" &&
			earlier.kind === "sheet" &&
			following?.kind === "sheet"
				? sheetVersionRecoveries(earlier, following, current)
				: [],
		[current, earlier, following],
	);
	return (
		<section data-version-changes aria-label="Changes from the current version">
			<Text as="h3" role="body" className="font-medium">
				Changes from the current version
			</Text>
			{changes.kind === "none" && (
				<Text as="p" role="label" tone="secondary">
					Nothing differs from the current version.
				</Text>
			)}
			{changes.kind === "sheet" && (
				<SheetChangeList
					changes={changes.changes}
					className="max-h-60 overflow-auto"
				/>
			)}
			{onRecoverSheet && recoveries.length > 0 && (
				<div className="mt-2 flex flex-wrap gap-2">
					{recoveries.map((recovery) => (
						<Button
							key={recovery.label}
							size="sm"
							variant="outline"
							className="max-w-full whitespace-normal wrap-anywhere max-sm:min-h-11"
							onClick={() => onRecoverSheet(recovery)}
						>
							{recovery.label}
						</Button>
					))}
				</div>
			)}
			{changes.kind === "summary" && (
				<ul className="list-disc pl-5">
					{changes.sentences.map((sentence) => (
						<li key={sentence}>
							<Text as="span" role="label" tone="secondary">
								{sentence}
							</Text>
						</li>
					))}
				</ul>
			)}
			{changes.kind === "document" && (
				<>
					{onReview && (
						<Button
							variant="outline"
							className="my-2 max-sm:min-h-11"
							onClick={() => onReview(changes.parts)}
						>
							Review changes
						</Button>
					)}
					<Text as="p" role="label" tone="secondary">
						Struck-through text is removed; underlined text is brought back.
					</Text>
					<ul
						className="divide-y divide-kumo-hairline"
						aria-label="Document comparison"
					>
						{changes.parts.map((part, index) => (
							<Fragment key={index}>
								<UnchangedBlocks
									blocks={changes.context[index]!}
									afterChange={index > 0}
									beforeChange
								/>
								<li className="flex flex-col items-start gap-x-4 gap-y-2 py-2 sm:flex-row">
									<div className="min-w-0 type-tedix-body sm:flex-1">
										<VersionChangeText part={part} />
									</div>
									<Button
										size="sm"
										variant="outline"
										aria-label={`Restore this part (${index + 1} of ${changes.parts.length})`}
										onClick={() => onRestorePart(part)}
									>
										Restore this part
									</Button>
								</li>
							</Fragment>
						))}
						<UnchangedBlocks
							blocks={changes.context.at(-1)!}
							afterChange
							beforeChange={false}
						/>
					</ul>
				</>
			)}
		</section>
	);
}
