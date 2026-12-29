import { useQueries, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AppRuntimeRole } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	readAnswer,
	usePassingFailures,
} from "@/components/use-passing-failures";
import { osApi } from "@/lib/api";
import type { AppRuntimeHostDeps } from "@/lib/app-runtime-host-types";
import { subscribeOutputRevisionNotices } from "@/lib/output-revision-notices";
import {
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
} from "@/lib/query-options/workspaces";

/** How often a file opened alone is checked for other people's changes. */
export const ALONE_CHECK_MS = 5_000;

/** The newest saved revision of a file this tab has heard of. */
type KnownRevision = { revisionId: string; revision: number };

export function useAppRuntimeOutputRevisions(
	workspaceId: string,
	role: AppRuntimeRole | null,
	boundOutputs: readonly OsWorkspaceResource[],
	/** A file opened without its workspace has no live notices: ask instead. */
	alone = false,
) {
	const outputReads = useQueries({
		queries: boundOutputs.map((resource) => ({
			...outputDetailQueryOptions(resource.providerResourceId),
			enabled: role !== null && role !== "viewer",
		})),
	});
	const passing = usePassingFailures(
		workspaceId,
		boundOutputs.map((resource, index) => {
			const read = outputReads[index]!;
			const moved =
				read.isSuccess && read.data.output.workspaceId !== workspaceId;
			return {
				id: resource.providerResourceId,
				answer: moved ? "none" : readAnswer(read),
			};
		}),
	);
	// The newest revision of each bound file this tab has heard of: from a
	// change notice, from its own save, or from a re-check after reconnecting.
	// The file's content is not read again for any of them; the app fetches
	// only what changed.
	const [noticed, setNoticed] = useState<Record<string, KnownRevision>>({});
	// When each was heard, so an older copy of the file list is not mistaken
	// for news.
	const noticedAt = useRef<Record<string, number>>({});
	const savedRevisions = useRef<Record<string, KnownRevision>>({});
	const pendingSaves = useRef<Record<string, number>>({});
	const queuedNotices = useRef<Record<string, KnownRevision>>({});
	const notice = useCallback((outputId: string, next: KnownRevision) => {
		// The room can announce a save before its HTTP reply arrives.
		if (pendingSaves.current[outputId]) {
			if ((queuedNotices.current[outputId]?.revision ?? 0) < next.revision)
				queuedNotices.current[outputId] = next;
			return;
		}
		noticedAt.current[outputId] = Date.now();
		if ((savedRevisions.current[outputId]?.revision ?? 0) >= next.revision)
			return;
		setNoticed((current) =>
			(current[outputId]?.revision ?? 0) >= next.revision
				? current
				: { ...current, [outputId]: next },
		);
	}, []);
	const boundIds = boundOutputs
		.map((resource) => resource.providerResourceId)
		.join(",");
	const outputRevisions = outputReads.flatMap((read, index) => {
		const resource = boundOutputs[index];
		const current = read.data?.currentRevision;
		const heard = resource ? noticed[resource.providerResourceId] : undefined;
		return role !== null &&
			role !== "viewer" &&
			resource?.slot &&
			(read.isSuccess || passing.has(resource.providerResourceId)) &&
			read.data?.output.workspaceId === workspaceId &&
			current
			? [
					{
						slot: resource.slot,
						outputId: resource.providerResourceId,
						...(heard && heard.revision > current.revision
							? heard
							: { revisionId: current.id, revision: current.revision }),
					},
				]
			: [];
	});
	const knownRevisions = useRef<Record<string, KnownRevision>>({});
	knownRevisions.current = Object.fromEntries(
		outputRevisions.map((row) => [
			row.outputId,
			(savedRevisions.current[row.outputId]?.revision ?? 0) > row.revision
				? savedRevisions.current[row.outputId]!
				: { revisionId: row.revisionId, revision: row.revision },
		]),
	);
	const getKnownRevision = useCallback(
		(outputId: string) => knownRevisions.current[outputId]?.revision,
		[],
	);
	// Someone else's save is pushed to this tab through the workspace's live
	// room. The list of files (revision ids, no bodies) is read again only when
	// that connection comes back, because notices sent meanwhile are gone.
	const outputList = useQuery({
		...canvasOutputsQueryOptions(workspaceId),
		enabled:
			!alone && boundOutputs.length > 0 && role !== null && role !== "viewer",
	});
	const refetchOutputList = outputList.refetch;
	useEffect(() => {
		if (alone || !boundIds || role === null || role === "viewer") return;
		const bound = new Set(boundIds.split(","));
		return subscribeOutputRevisionNotices(workspaceId, (event) => {
			if (event.type === "resync") void refetchOutputList();
			else if (bound.has(event.outputId))
				notice(event.outputId, {
					revisionId: event.revisionId,
					revision: event.revision,
				});
		});
	}, [alone, boundIds, notice, refetchOutputList, role, workspaceId]);
	// A re-read list that names a revision this tab has not heard of: ask
	// which revision that is. The answer is a few bytes, not the file.
	const listReadAt = outputList.dataUpdatedAt;
	const movedOutputIds = (outputList.data?.items ?? [])
		.filter((item) => {
			const known = knownRevisions.current[item.id];
			return (
				known &&
				item.currentRevisionId &&
				item.currentRevisionId !== known.revisionId &&
				listReadAt > (noticedAt.current[item.id] ?? 0)
			);
		})
		.map((item) => `${item.id}:${item.currentRevisionId}`)
		.join(",");
	useEffect(() => {
		let active = true;
		for (const entry of movedOutputIds.split(",").filter(Boolean)) {
			const [outputId, revisionId] = entry.split(":") as [string, string];
			const known = knownRevisions.current[outputId];
			if (!known || known.revisionId === revisionId) continue;
			void osApi.osWorkspaces.outputs
				.changes({ outputId, sinceRevision: known.revision })
				.then(({ revision }) => {
					if (active)
						notice(outputId, {
							revisionId: revision.id,
							revision: revision.revision,
						});
				})
				.catch(() => undefined);
		}
		return () => {
			active = false;
		};
	}, [movedOutputIds, notice]);

	const patchOutput = useCallback<
		NonNullable<AppRuntimeHostDeps["patchOutput"]>
	>(
		async (input) => {
			const id = input.outputId;
			pendingSaves.current[id] = (pendingSaves.current[id] ?? 0) + 1;
			try {
				const saved = await osApi.osWorkspaces.outputs.patch({
					outputId: input.outputId,
					expectedWorkspaceId: input.workspaceId,
					baseRevision: input.baseRevision,
					patch: input.patch,
					...(input.liveSeq === undefined ? {} : { liveSeq: input.liveSeq }),
					...(input.suggesting ? { suggesting: true } : {}),
					// The editor's own saves are grouped into one activity
					// entry per burst and thinned later; a save someone
					// asked for is a version of its own.
					...(input.explicit
						? { note: "Saved from workspace app" }
						: { autosave: true }),
				});
				// This tab's own save is not news to it.
				if (
					(savedRevisions.current[id]?.revision ?? 0) < saved.revision.revision
				)
					savedRevisions.current[id] = {
						revisionId: saved.revision.id,
						revision: saved.revision.revision,
					};
				noticedAt.current[id] = Date.now();
				return saved;
			} finally {
				pendingSaves.current[id]!--;
				if (!pendingSaves.current[id]) {
					const queued = queuedNotices.current[id];
					delete queuedNotices.current[id];
					if (queued) notice(id, queued);
				}
			}
		},
		[notice],
	);
	const readOutputChanges = useCallback<
		NonNullable<AppRuntimeHostDeps["readOutputChanges"]>
	>(
		async (input) => {
			const changes = await osApi.osWorkspaces.outputs.changes({
				outputId: input.outputId,
				sinceRevision: input.sinceRevision,
			});
			if (changes.output.workspaceId !== input.workspaceId)
				throw new Error(
					"This file moved to another workspace. Reopen it before continuing.",
				);
			notice(input.outputId, {
				revisionId: changes.revision.id,
				revision: changes.revision.revision,
			});
			return changes;
		},
		[notice],
	);

	useEffect(() => {
		if (!alone || !boundIds || role === null || role === "viewer") return;
		const timer = setInterval(() => {
			if (document.visibilityState !== "visible") return;
			for (const outputId of boundIds.split(",")) {
				const known = knownRevisions.current[outputId];
				if (known && !pendingSaves.current[outputId])
					void readOutputChanges({
						workspaceId,
						outputId,
						slot: "",
						sinceRevision: known.revision,
					}).catch(() => undefined);
			}
		}, ALONE_CHECK_MS);
		return () => clearInterval(timer);
	}, [alone, boundIds, readOutputChanges, role, workspaceId]);

	return {
		outputReads,
		/** The files whose re-read fails for the moment; they stay open. */
		passing,
		outputRevisions,
		getKnownRevision,
		patchOutput,
		readOutputChanges,
	};
}
