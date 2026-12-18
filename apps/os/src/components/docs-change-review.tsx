import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DocsChange } from "@tedix/api-contract/contracts/docs";
import { useId, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { LoadError } from "@/components/kumo/alert";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Collection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { formatCount, useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { absoluteTime, normalizeD1Timestamp } from "@/lib/time";
import {
	docsChangeDiffQueryOptions,
	docsSiteWorkspaceQueryOptions,
} from "@/lib/query-options/sites";

export const REVIEWABLE_DOCS_CHANGE_STATUSES: ReadonlyArray<
	DocsChange["status"]
> = ["proposed", "validating", "validated", "rejected"];

const STATUS_LABELS: Record<
	DocsChange["status"],
	{ label: string; variant: "outline" | "warning" | "success" | "error" }
> = {
	proposed: { label: "Needs review", variant: "outline" },
	validating: { label: "Building preview", variant: "warning" },
	validated: { label: "Preview ready", variant: "success" },
	committed: { label: "Committed", variant: "outline" },
	rejected: { label: "Preview failed", variant: "error" },
};

const DIFF_LINE_LIMIT = 2_000;

function DiffText({ diff }: { diff: string }) {
	const [showAll, setShowAll] = useState(false);
	const diffId = useId();
	useOsFormattingPreferences();
	if (!diff.trim())
		return (
			<Text role="body" tone="secondary">
				This change has no differences.
			</Text>
		);
	const lines = diff.split("\n");
	if (diff.endsWith("\n")) lines.pop();
	const visibleLines = showAll ? lines : lines.slice(0, DIFF_LINE_LIMIT);

	return (
		<>
			{lines.length > DIFF_LINE_LIMIT ? (
				<Button
					type="button"
					size="sm"
					variant="outline"
					className="mb-2"
					aria-controls={diffId}
					aria-expanded={showAll}
					onClick={() => setShowAll((expanded) => !expanded)}
				>
					{showAll
						? "Show fewer lines"
						: `Show all ${formatCount(lines.length)} lines`}
				</Button>
			) : null}
			<pre
				id={diffId}
				className="max-h-96 overflow-auto rounded-md border border-kumo-hairline p-3 type-tedix-caption"
				aria-label="Proposed changes diff"
			>
				{visibleLines.map((line, index) => (
					<span
						key={index}
						className={`block ${
							line.startsWith("+") && !line.startsWith("+++")
								? "bg-kumo-success-tint"
								: line.startsWith("-") && !line.startsWith("---")
									? "bg-kumo-danger-tint"
									: line.startsWith("@@")
										? "text-kumo-subtle"
										: ""
						}`}
					>
						{line || " "}
					</span>
				))}
			</pre>
		</>
	);
}

function DocsChangeDiff({ changeId }: { changeId: string }) {
	const diff = useQuery(docsChangeDiffQueryOptions(changeId));
	if (diff.isPending) return <ListSkeleton rows={1} rowClassName="h-24" />;
	if (diff.isError)
		return (
			<LoadError
				title="The diff is unavailable"
				error={diff.error}
				retrying={diff.isFetching}
				onRetry={() => void diff.refetch()}
			/>
		);
	return <DiffText diff={diff.data.diff} />;
}

function DocsChangeItem({
	siteId,
	change,
	canBuild,
	canCommit,
}: {
	siteId: string;
	change: DocsChange;
	canBuild: boolean;
	canCommit: boolean;
}) {
	const queryClient = useQueryClient();
	const refresh = () =>
		void queryClient.invalidateQueries(docsSiteWorkspaceQueryOptions(siteId));
	const onError = (error: unknown) =>
		toast.error(errorMessage(error, "The documentation request failed."));
	const buildPreview = useMutation({
		mutationFn: () => osApi.docs.validateChange({ changeId: change.id }),
		onSuccess: () => {
			refresh();
			toast.success("Preview build started");
		},
		onError,
	});
	const openPreview = useMutation({
		mutationFn: async ({ buildId, tab }: { buildId: string; tab: Window }) => {
			try {
				const { previewUrl } = await osApi.docs.getPreviewLink({ buildId });
				if (!tab.closed) tab.location.replace(previewUrl);
			} catch (error) {
				tab.close();
				throw error;
			}
		},
		onError,
	});
	const openPreviewTab = (buildId: string) => {
		// Open during the click and keep a handle to navigate after the lookup.
		const tab = window.open("about:blank", "_blank");
		if (!tab) {
			toast.error("Allow pop-ups to open the preview.");
			return;
		}
		tab.opener = null;
		const referrer = tab.document.createElement("meta");
		referrer.name = "referrer";
		referrer.content = "no-referrer";
		tab.document.head.append(referrer);
		openPreview.mutate({ buildId, tab });
	};
	const commit = useMutation({
		mutationFn: () => osApi.docs.commitChange({ changeId: change.id }),
		onSuccess: () => {
			refresh();
			toast.success("Change committed");
		},
		onError,
	});
	const status = STATUS_LABELS[change.status];
	return (
		<li className="grid gap-3 px-4 py-3">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="min-w-0">
					<Text role="body" className="break-words">
						{change.message}
					</Text>
					<Text as="p" role="caption" tone="secondary" className="break-all">
						{change.path} · proposed{" "}
						{absoluteTime(normalizeD1Timestamp(change.createdAt))}
					</Text>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Badge variant={status.variant}>{status.label}</Badge>
					{canBuild && change.status === "proposed" ? (
						<Button
							size="sm"
							variant="outline"
							disabled={buildPreview.isPending}
							onClick={() => buildPreview.mutate()}
						>
							Build preview
						</Button>
					) : null}
					{change.status === "validated" && change.previewBuildId ? (
						<Button
							size="sm"
							variant="outline"
							disabled={openPreview.isPending}
							onClick={() => openPreviewTab(change.previewBuildId!)}
						>
							Open preview
						</Button>
					) : null}
					{canCommit && change.status === "validated" ? (
						<Button
							size="sm"
							disabled={commit.isPending}
							onClick={() => commit.mutate()}
						>
							Commit
						</Button>
					) : null}
				</div>
			</div>
			<Collapsible>
				<CollapsibleTrigger>Show diff</CollapsibleTrigger>
				<CollapsibleContent>
					<DocsChangeDiff changeId={change.id} />
				</CollapsibleContent>
			</Collapsible>
		</li>
	);
}

export function DocsChangeReview({
	siteId,
	changes,
	canBuild,
	canCommit,
}: {
	siteId: string;
	changes: DocsChange[];
	canBuild: boolean;
	canCommit: boolean;
}) {
	if (!changes.length)
		return (
			<Text role="body" tone="secondary">
				No proposed changes.
			</Text>
		);
	return (
		<Collection>
			{changes.map((change) => (
				<DocsChangeItem
					key={change.id}
					siteId={siteId}
					change={change}
					canBuild={canBuild}
					canCommit={canCommit}
				/>
			))}
		</Collection>
	);
}
