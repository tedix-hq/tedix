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
	type VersionChangeLine,
} from "@/lib/version-changes";

export type RestoreRequest = {
	revision: number;
	base: { id: string; revision: number };
};

/** Unchanged lines kept beside a change, to show where it is. */
const NEARBY = 1;

/** A long unchanged stretch folds away, so the changes stand together. */
function foldUnchanged(lines: readonly VersionChangeLine[]) {
	const near = lines.map((_, index) =>
		lines
			.slice(Math.max(0, index - NEARBY), index + NEARBY + 1)
			.some(({ kind }) => kind !== "same"),
	);
	const groups: { start: number; lines: VersionChangeLine[]; far: boolean }[] =
		[];
	lines.forEach((line, index) => {
		const far = !near[index];
		if (groups.at(-1)?.far !== far)
			groups.push({ start: index, lines: [], far });
		groups.at(-1)!.lines.push(line);
	});
	return groups;
}

/**
 * What restoring would change: the current version against this one. Marked
 * with words and symbols as well as colour.
 */
function VersionChanges({
	current,
	earlier,
}: {
	current: Parameters<typeof describeVersionChanges>[0];
	earlier: Parameters<typeof describeVersionChanges>[1];
}) {
	const changes = describeVersionChanges(current, earlier);
	const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(new Set());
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
			{changes.kind === "lines" && (
				<>
					<Text as="p" role="label" tone="secondary">
						Restoring adds {changes.added} and removes {changes.removed}{" "}
						{changes.added + changes.removed === 1 ? "block" : "blocks"}{" "}
						compared with today.
					</Text>
					<ul className="grid gap-1" aria-label="Changed blocks">
						{foldUnchanged(changes.lines).map((group) =>
							group.far &&
							group.lines.length > 1 &&
							!unfolded.has(group.start) ? (
								<li key={group.start}>
									<Button
										size="sm"
										variant="ghost"
										onClick={() =>
											setUnfolded((shown) => new Set(shown).add(group.start))
										}
									>
										Show {group.lines.length} unchanged blocks
									</Button>
								</li>
							) : (
								<Fragment key={group.start}>
									{group.lines.map((line, index) => (
										<li
											key={index}
											data-change={line.kind}
											className={`whitespace-pre-wrap rounded px-2 py-1 [overflow-wrap:anywhere] ${
												line.kind === "added"
													? "bg-kumo-success-tint"
													: line.kind === "removed"
														? "bg-kumo-danger-tint line-through"
														: "text-kumo-subtle"
											}`}
										>
											<span className="font-medium">
												{line.kind === "added"
													? "+ Added by restoring: "
													: line.kind === "removed"
														? "− Removed by restoring: "
														: ""}
											</span>
											{line.text}
										</li>
									))}
								</Fragment>
							),
						)}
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
							<VersionChanges current={base.content} earlier={content} />
						))}
					<div data-version-content className="min-w-0 overflow-x-auto">
						<SavedOutputContentView outputId={outputId} content={content} />
					</div>
				</div>
			)}
		</>
	);
}
