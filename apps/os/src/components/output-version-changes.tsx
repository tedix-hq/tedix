import { Fragment, useMemo, useState } from "react";
import type { SheetContent } from "@tedix/api-contract/schemas/os-output-content";
import { sheetChanges } from "@tedix/api-contract/utils/sheet-changes";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { SheetChangeList } from "@/components/sheet-change-list";
import {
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

function VersionChangeText({ part }: { part: DocumentVersionChange }) {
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
					const added = inline.modified[index]!;
					return (
						<Fragment key={index}>
							{unchanged}
							{from < to && (
								<>
									<span className="sr-only">Removed by restoring: </span>
									<del className="bg-kumo-danger-tint">
										{current.slice(from, to)}
									</del>
								</>
							)}
							{added.from < added.to && (
								<>
									<span className="sr-only">Added by restoring: </span>
									<ins
										className={`bg-kumo-success-tint ${from < to ? "ml-1" : ""}`}
									>
										{earlier.slice(added.from, added.to)}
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
					<span className="font-medium">− Removed by restoring: </span>
					<del>{text}</del>
				</p>
			))}
			{part.earlier.map((text, index) => (
				<p key={index} className="rounded bg-kumo-success-tint px-2 py-1">
					<span className="font-medium">+ Added by restoring: </span>
					<ins>{text}</ins>
				</p>
			))}
		</div>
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
	onRestorePart,
}: {
	current: Parameters<typeof describeVersionChanges>[0];
	earlier: Parameters<typeof describeVersionChanges>[1];
	onRestorePart: (part: DocumentVersionChange) => void;
}) {
	const changes = useMemo(
		() => describeVersionChanges(current, earlier),
		[current, earlier],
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
								<li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 py-2">
									<div className="min-w-0 flex-1 type-tedix-body">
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
