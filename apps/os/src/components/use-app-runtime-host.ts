import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { AppRuntimeRole } from "@tedix/api-contract/schemas/os-app-runtime";
import { useAppRuntimeDrafts } from "@/components/app-runtime-draft-store";
import { osApi } from "@/lib/api";
import { appRuntimeContextFromManifest } from "@/lib/app-runtime-context";
import { exportAppRuntimeOutput } from "@/lib/app-runtime-export";
import { handleAppRuntimeCall } from "@/lib/app-runtime-host";
import { replaceAppRuntimeOutput } from "@/lib/app-runtime-output";
import { osQueryKeys } from "@/lib/os-query-options";
import { subscribeOutputRevisionNotices } from "@/lib/output-revision-notices";
import { outputLiveChannel } from "@/lib/output-live-channel";
import { usePresentationAppearance } from "@/lib/presentation-appearance";
import { workspaceOpenQueryOptions } from "@/lib/query-options/workspace-apps";
import {
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	outputImageQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	askedTurnStatus,
	askWorkspaceChat,
} from "@/lib/workspace-chat-draft-handoff";

// The collaborator graph recomputes the role on every open. A viewer has
// no runtime grants.
function roleFromOpen(
	opened: { role: "use" | "build"; isOwner: boolean } | undefined,
	failed: boolean,
): AppRuntimeRole | null {
	if (failed) return "viewer";
	if (!opened) return null;
	return opened.isOwner ? "owner" : opened.role;
}

/**
 * After a changed-only save, the workspace's file lists are refreshed at most
 * this often. An editor saves several times a second while someone types;
 * the lists only show that the file changed.
 */
const LIST_REFRESH_AFTER_SAVE_MS = 5_000;

/** The newest saved revision of a file this tab has heard of. */
type KnownRevision = { revisionId: string; revision: number };

export function useAppRuntimeHost({
	workspaceId,
	gadgetId,
	gadgetName,
	manifest,
	revision,
	revisionId,
	liveRevisionId,
	draftScopeId,
	callServer,
}: {
	workspaceId: string;
	gadgetId: string;
	gadgetName: string;
	manifest: OsGadgetManifest;
	revision: number;
	revisionId?: string;
	liveRevisionId?: string;
	draftScopeId?: string;
	callServer?: (method: string, args: JsonValue[]) => Promise<JsonValue>;
}) {
	const queryClient = useQueryClient();
	const resources = useQuery(workspaceResourcesQueryOptions(workspaceId));
	const appDrafts = useAppRuntimeDrafts();
	const opened = useQuery(workspaceOpenQueryOptions(workspaceId, gadgetId));
	const role = roleFromOpen(opened.data, opened.isError);
	const appearance = usePresentationAppearance();
	const context = useMemo(
		() =>
			appRuntimeContextFromManifest(manifest, {
				workspaceId,
				gadget: { id: gadgetId, name: gadgetName, revision },
				role: role ?? "viewer",
				appearance,
			}),
		[appearance, gadgetId, gadgetName, manifest, revision, role, workspaceId],
	);
	const grantedSlots = useMemo(
		() => [...new Set(context.grants.map((grant) => grant.slot))].sort(),
		[context.grants],
	);
	// The workspace list is bounded. Older files can have a valid binding
	// outside that list, so resolve missing bindings by their exact slots.
	const missingSlots = useMemo(() => {
		if (!resources.data?.truncated) return [];
		const listed = new Set(
			resources.data.items.map((resource) => resource.slot),
		);
		return grantedSlots.filter((slot) => !listed.has(slot));
	}, [resources.data, grantedSlots]);
	const missingSlotResources = useQuery({
		...workspaceResourcesQueryOptions(
			workspaceId,
			missingSlots.length ? missingSlots : undefined,
		),
		enabled: role !== null && role !== "viewer" && missingSlots.length > 0,
	});
	const resourceRows = useMemo(() => {
		const items = resources.data?.items;
		const additional = missingSlotResources.data?.items.filter(
			(resource) =>
				resource.slot !== null && missingSlots.includes(resource.slot),
		);
		return additional?.length ? [...(items ?? []), ...additional] : items;
	}, [resources.data?.items, missingSlotResources.data?.items, missingSlots]);
	const boundOutputs = useMemo(
		() =>
			(resourceRows ?? []).filter(
				(resource) =>
					resource.workspaceId === workspaceId &&
					resource.status === "active" &&
					resource.providerId === "tedix" &&
					resource.resourceType === "output" &&
					context.grants.some(
						(grant) =>
							grant.slot === resource.slot &&
							grant.operations.includes("outputs.read"),
					),
			),
		[resourceRows, context.grants, workspaceId],
	);
	const outputReads = useQueries({
		queries: boundOutputs.map((resource) => ({
			...outputDetailQueryOptions(resource.providerResourceId),
			enabled: role !== null && role !== "viewer",
		})),
	});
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
			read.isSuccess &&
			read.data.output.workspaceId === workspaceId &&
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
	// Someone else's save is pushed to this tab through the workspace's live
	// room. The list of files (revision ids, no bodies) is read again only when
	// that connection comes back, because notices sent meanwhile are gone.
	const outputList = useQuery({
		...canvasOutputsQueryOptions(workspaceId),
		enabled: boundOutputs.length > 0 && role !== null && role !== "viewer",
	});
	const refetchOutputList = outputList.refetch;
	useEffect(() => {
		if (!boundIds || role === null || role === "viewer") return;
		const bound = new Set(boundIds.split(","));
		return subscribeOutputRevisionNotices(workspaceId, (event) => {
			if (event.type === "resync") void refetchOutputList();
			else if (bound.has(event.outputId))
				notice(event.outputId, {
					revisionId: event.revisionId,
					revision: event.revision,
				});
		});
	}, [boundIds, notice, refetchOutputList, role, workspaceId]);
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
	const listRefresh = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	useEffect(() => () => clearTimeout(listRefresh.current), []);

	const onCall = useCallback(
		(method: unknown, args: unknown) =>
			handleAppRuntimeCall(
				{
					context,
					callServer,
					readPlatformCostMargin: (input) =>
						osApi.billing.getPlatformCostMargin(input),
					exportOutput: exportAppRuntimeOutput,
					replaceOutput: replaceAppRuntimeOutput,
					patchOutput: async (input) => {
						const id = input.outputId;
						pendingSaves.current[id] = (pendingSaves.current[id] ?? 0) + 1;
						try {
							const saved = await osApi.osWorkspaces.outputs.patch({
								outputId: input.outputId,
								expectedWorkspaceId: input.workspaceId,
								baseRevision: input.baseRevision,
								patch: input.patch,
								// The editor's own saves are grouped into one activity
								// entry per burst and thinned later; a save someone
								// asked for is a version of its own.
								...(input.explicit
									? { note: "Saved from workspace app" }
									: { autosave: true }),
							});
							// This tab's own save is not news to it.
							if (
								(savedRevisions.current[id]?.revision ?? 0) <
								saved.revision.revision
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
					liveOutput: async ({ outputId, action, args }) => {
						const channel = outputLiveChannel(workspaceId);
						if (!channel?.connected)
							throw new Error("The workspace's live connection is closed.");
						if (action === "stamp" || action === "leave") {
							channel.send(
								action === "leave"
									? { t: "live.leave", outputId }
									: {
											t: "live.stamp",
											outputId,
											revision: Number(args.revision),
											revisionId: String(args.revisionId),
											seq: Number(args.seq),
										},
							);
							return null;
						}
						const reply = await channel.request(
							action === "join"
								? {
										t: "live.join",
										outputId,
										offer: args.offer as never,
									}
								: { t: "live.ops", outputId, ops: args.ops as never },
						);
						return reply.t === "live.state"
							? reply.view
							: { seq: reply.seq, results: reply.results };
					},
					readOutputChanges: async (input) => {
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
					askAgent: (input) =>
						askWorkspaceChat(workspaceId, { ...input, fromAppId: gadgetId }),
					agentStatus: (turnId) => askedTurnStatus(gadgetId, turnId),
					uploadOutputImage: async (input) =>
						(await osApi.osWorkspaces.outputs.uploadImage(input)).reference,
					readOutputImage: async (input) =>
						(await queryClient.fetchQuery(outputImageQueryOptions(input)))
							.dataUrl,
					operations: manifest.operations,
					appRevisionId:
						draftScopeId ??
						(revisionId === liveRevisionId ? undefined : revisionId),
					drafts: appDrafts ?? undefined,
					onWrite: (patchedOutputId) => {
						if (!patchedOutputId)
							return void queryClient.invalidateQueries({
								queryKey: osQueryKeys.outputs(),
							});
						// A changed-only save: the open file is not read again. Its
						// cached copy is marked old for whoever opens it next, and the
						// lists that show files catch up shortly, not on every save.
						const detailKey = JSON.stringify(
							outputDetailQueryOptions(patchedOutputId).queryKey,
						);
						void queryClient.invalidateQueries({
							queryKey: outputDetailQueryOptions(patchedOutputId).queryKey,
							refetchType: "none",
						});
						listRefresh.current ??= setTimeout(() => {
							listRefresh.current = undefined;
							void queryClient.invalidateQueries({
								queryKey: osQueryKeys.outputs(),
								predicate: (query) =>
									JSON.stringify(query.queryKey) !== detailKey,
							});
						}, LIST_REFRESH_AFTER_SAVE_MS);
					},
					resources: resourceRows ?? [],
					refreshResources: async () =>
						(
							await queryClient.fetchQuery({
								...workspaceResourcesQueryOptions(
									workspaceId,
									grantedSlots.length ? grantedSlots : undefined,
								),
								staleTime: 0,
							})
						).items,
					readOutput: async (outputId) => {
						const detail = await queryClient.fetchQuery({
							...outputDetailQueryOptions(outputId),
							staleTime: 0,
						});
						if (detail.output.workspaceId !== workspaceId)
							throw new Error(
								"This file moved to another workspace. Reopen it before continuing.",
							);
						return detail.currentRevision.content;
					},
					readOutputRevision: async (outputId, revision) => {
						const options = outputDetailQueryOptions(outputId);
						const cached = queryClient.getQueryData(options.queryKey);
						const detail = await queryClient.fetchQuery({
							...options,
							// Reuse the host's read on open. A local patch invalidates
							// it; a newer remote notice can also make it out of date.
							...(revision === undefined &&
							cached &&
							(knownRevisions.current[outputId]?.revision ?? 0) >
								cached.currentRevision.revision
								? { staleTime: 0 }
								: {}),
						});
						if (detail.output.workspaceId !== workspaceId)
							throw new Error(
								"This file moved to another workspace. Reopen it before continuing.",
							);
						if (revision === undefined)
							return {
								output: detail.output,
								revision: detail.currentRevision,
							};
						const earlier = (
							await osApi.osWorkspaces.outputs.history({ outputId, revision })
						).revisions.find((row) => row.revision === revision);
						if (!earlier?.content)
							throw new Error(
								"The version your unsaved changes were made from is no longer available.",
							);
						return {
							output: detail.output,
							revision: earlier,
						};
					},
				},
				method,
				args,
			),
		[
			context,
			callServer,
			queryClient,
			resourceRows,
			grantedSlots,
			manifest.operations,
			revisionId,
			liveRevisionId,
			draftScopeId,
			appDrafts,
			workspaceId,
			notice,
			gadgetId,
		],
	);
	return {
		resources,
		missingSlotResources,
		resourceRows,
		appDrafts,
		opened,
		role,
		context,
		boundOutputs,
		outputReads,
		outputRevisions,
		onCall,
	};
}
