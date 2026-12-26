import type {
	OsGadget,
	OsGadgetRevision,
} from "@tedix/api-contract/schemas/os-gadgets";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";
import { AppDraftCard } from "@/components/app-draft-card";
import { Text } from "@/components/kumo/text";
import { isNotFoundError } from "@/lib/orpc-error";
import {
	APP_DRAFT_STATUSES,
	type AppDraft,
	appDraftFileChanges,
	appDraftsFrom,
} from "@/lib/app-runtime-drafts";
import { appRuntimeCodeQueryOptions } from "@/lib/query-options/workspace-apps";
import { collaborationProposalsQueryOptions } from "@/lib/query-options/workspaces";

const DRAFT_LIST_LIMIT = 20;
/**
 * Drafts arrive from chat and agents while the panel is open. The workspace
 * event stream announces them; this poll is the fast path only until it opens.
 */
const DRAFT_POLL_MS = 15_000;

/** Open and approved drafts of one runtime app, in the order the API lists them. */
export function useAppDrafts(
	workspaceId: string,
	gadgetId: string,
	enabled: boolean,
): AppDraft[] {
	const streamOpen = useWorkspaceEventStreamOpen();
	const proposals = useQuery({
		...collaborationProposalsQueryOptions({
			workspaceId,
			documentType: "gadget",
			documentId: gadgetId,
			statuses: APP_DRAFT_STATUSES,
			limit: DRAFT_LIST_LIMIT,
		}),
		enabled,
		refetchInterval: enabled
			? workspacePollMs(streamOpen, DRAFT_POLL_MS)
			: false,
	});
	return useMemo(
		() => appDraftsFrom(proposals.data?.items ?? []),
		[proposals.data],
	);
}

/**
 * The Drafts view of a runtime app: every open draft with what it changes,
 * a preview that runs the draft's screen in its own sandbox, and the decision.
 * Server calls use the proposal's isolated facet; accepting records its files
 * as the next revision.
 */
export function AppRuntimeDrafts({
	workspaceId,
	gadget,
	revision,
	drafts,
	mergeBlockedReason,
	onMerged,
}: {
	workspaceId: string;
	gadget: OsGadget;
	revision: OsGadgetRevision;
	drafts: readonly AppDraft[];
	mergeBlockedReason?: string;
	onMerged: (revision: number, revisionId: string) => void;
}) {
	const liveCode = useQuery(
		appRuntimeCodeQueryOptions(workspaceId, gadget.id, revision.id),
	);
	const liveFiles = liveCode.data?.code?.files ?? null;
	const baseIds = [
		...new Set(drafts.map(({ proposal }) => proposal.baseRevisionId)),
	].filter((id) => id !== revision.id);
	const bases = useQueries({
		queries: baseIds.map((id) =>
			appRuntimeCodeQueryOptions(workspaceId, gadget.id, id),
		),
	});
	const baseById = new Map(baseIds.map((id, index) => [id, bases[index]!]));
	const comparisons = drafts.map(({ proposal, content }) => {
		const base =
			proposal.baseRevisionId === revision.id
				? liveCode
				: baseById.get(proposal.baseRevisionId)!;
		const baseFiles = base.data?.code?.files;
		const changes = baseFiles
			? appDraftFileChanges(
					{
						files: baseFiles,
						manifest:
							proposal.baseRevisionId === revision.id
								? revision.manifest
								: base.data?.manifest,
					},
					content,
				)
			: null;
		const changedPaths = changes?.map(({ path }) => path) ?? [];
		const liveOverlap = new Set(content.conflictingPaths);
		if (baseFiles && liveFiles) {
			for (const path of changedPaths)
				if (baseFiles[path] !== liveFiles[path]) liveOverlap.add(path);
		}
		return {
			changes,
			changedPaths,
			liveOverlap: [...liveOverlap],
			missingBase: base.data?.code === null || isNotFoundError(base.error),
		};
	});
	const [chosenPreview, setPreviewing] = useState<string | null>();
	// A person decides by looking, so one waiting change starts on screen.
	const previewing =
		chosenPreview === undefined && drafts.length === 1
			? drafts[0]!.proposal.id
			: chosenPreview;
	return (
		<section className="grid min-w-0 gap-3" aria-label="Drafts" data-app-drafts>
			<Text as="p" role="label" tone="secondary" className="m-0">
				{drafts.length === 1
					? "A change to this app is waiting for you."
					: `${drafts.length} changes to this app are waiting for you.`}{" "}
				Everyone keeps using version {revision.revision} until you publish one.
			</Text>
			{mergeBlockedReason && (
				<Text as="p" role="label" tone="warning" className="m-0">
					{mergeBlockedReason}
				</Text>
			)}
			{drafts.map((draft, index) => {
				const comparison = comparisons[index]!;
				const overlappingNumbers = comparisons.flatMap(
					({ changedPaths }, otherIndex) =>
						otherIndex !== index &&
						comparison.changedPaths.some((path) => changedPaths.includes(path))
							? [otherIndex + 1]
							: [],
				);
				return (
					<AppDraftCard
						key={draft.proposal.id}
						number={index + 1}
						only={drafts.length === 1}
						workspaceId={workspaceId}
						gadget={gadget}
						revision={revision}
						draft={draft}
						changes={comparison.changes}
						liveOverlap={comparison.liveOverlap}
						missingBase={comparison.missingBase}
						overlappingNumbers={overlappingNumbers}
						previewing={previewing === draft.proposal.id}
						onPreviewChange={(open) =>
							setPreviewing(open ? draft.proposal.id : null)
						}
						mergeBlockedReason={mergeBlockedReason}
						onMerged={onMerged}
					/>
				);
			})}
		</section>
	);
}
