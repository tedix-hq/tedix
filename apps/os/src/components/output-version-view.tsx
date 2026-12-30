import { ArrowLeft } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { LoadingArea } from "@/components/loading-area";
import { SavedOutputContentView } from "@/components/saved-output-content";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQuery } from "@/lib/os-query-options";
import {
	describeVersionChanges,
	type DocumentVersionChange,
} from "@/lib/version-changes";

export type RestoreRequest = {
	revision: number;
	base: { id: string; revision: number };
	part?: DocumentVersionChange;
};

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

/**
 * What restoring would change: the current version against this one. Marked
 * with words and symbols as well as colour.
 */
function VersionChanges({
	current,
	earlier,
	onRestorePart,
}: {
	current: Parameters<typeof describeVersionChanges>[0];
	earlier: Parameters<typeof describeVersionChanges>[1];
	onRestorePart: (part: DocumentVersionChange) => void;
}) {
	const changes = describeVersionChanges(current, earlier);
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

/** One earlier version, read-only. */
export function VersionView({
	outputId,
	revision,
	isCurrent,
	note,
	onBack,
	onRestore,
}: {
	outputId: string;
	revision: number;
	isCurrent: boolean;
	note?: string | null;
	onBack: () => void;
	onRestore: (request: RestoreRequest) => void;
}) {
	const version = useQuery(
		osQuery.osWorkspaces.outputs.history.queryOptions({
			input: { outputId, revision },
		}),
	);
	const current = useQuery(
		osQuery.osWorkspaces.outputs.get.queryOptions({
			input: { outputId },
			enabled: !isCurrent,
		}),
	);
	const base =
		!isCurrent && !current.isError ? current.data?.currentRevision : undefined;
	const content = version.data?.revisions[0]?.content;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				<Button variant="outline" size="sm" onClick={onBack}>
					<ArrowLeft size={14} /> All versions
				</Button>
				{!version.isError && content && base?.content && (
					<Button size="sm" onClick={() => onRestore({ revision, base })}>
						Restore this version
					</Button>
				)}
			</div>
			{note && (
				<Collapsible>
					<CollapsibleDefaultTrigger>Version note</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<Text as="p" role="body" tone="secondary" className="wrap-anywhere">
							{note}
						</Text>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			{version.isPending ? (
				<LoadingArea label="Loading version" />
			) : version.isError || !content ? (
				<LoadError
					title={
						version.isError
							? fileActionRefusal(version.error, "open this version")
							: "That version is no longer available."
					}
					onRetry={() => version.refetch()}
					retrying={version.isFetching}
				/>
			) : (
				<div className="grid gap-4">
					{!isCurrent &&
						!(content.kind === "document" && content.file) &&
						(current.isPending ? (
							<ListSkeleton rows={2} rowClassName="h-4" />
						) : !base?.content ? (
							<LoadError
								title="Changes could not be loaded"
								error={current.error}
								onRetry={() => current.refetch()}
								retrying={current.isFetching}
							/>
						) : (
							<VersionChanges
								current={base.content}
								earlier={content}
								onRestorePart={(part) => onRestore({ revision, base, part })}
							/>
						))}
					<div data-version-content className="min-w-0 overflow-x-auto">
						<SavedOutputContentView outputId={outputId} content={content} />
					</div>
				</div>
			)}
		</>
	);
}
