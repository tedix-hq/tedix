import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { parseLiveClientFrame } from "@/collab/protocol";
import { sendKeys } from "@/lib/send-key";
import { osApi } from "@/lib/api";
import { exportAppRuntimeOutput } from "@/lib/app-runtime-export";
import { handleAppRuntimeCall } from "@/lib/app-runtime-host";
import type { AppRuntimeHostDeps } from "@/lib/app-runtime-host-types";
import { replaceAppRuntimeOutput } from "@/lib/app-runtime-output";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { outputLiveChannel } from "@/lib/output-live-channel";
import { readOutputPlace } from "@/lib/output-places";
import { SavedOutputDecisionSourceSchema } from "@tedix/api-contract/schemas/os-recommendation-review";
import { activeMemberOptions } from "@/components/work-form-pickers";
import {
	membersListQueryOptions,
	operationalContextQueryOptions,
} from "@/lib/query-options/admin";
import { projectPortfolioQueryOptions } from "@/lib/query-options/projects";
import {
	outputDetailQueryOptions,
	outputImageQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	askedTurnStatus,
	askWorkspaceChat,
} from "@/lib/workspace-chat-draft-handoff";

/**
 * After a changed-only save, the workspace's file lists are refreshed at most
 * this often. An editor saves several times a second while someone types;
 * the lists only show that the file changed.
 */
const LIST_REFRESH_AFTER_SAVE_MS = 5_000;

async function readDocumentTasks(
	workspaceId: string,
	sourceDocumentId: string,
	id?: string,
) {
	const tasks = [];
	let offset = 0;
	while (true) {
		const { data, pagination } = await osApi.workItems.list({
			workspaceId,
			sourceDocumentId,
			offset,
			limit: id ? 1 : 100,
			...(id && { idPrefix: id }),
		});
		tasks.push(...data);
		if (id || !pagination.hasMore || !data.length) return tasks;
		offset += data.length;
	}
}

type AppRuntimeBridgeOptions = Pick<
	AppRuntimeHostDeps,
	| "context"
	| "callServer"
	| "operations"
	| "appRevisionId"
	| "drafts"
	| "patchOutput"
	| "readOutputChanges"
> & {
	resourceRows: AppRuntimeHostDeps["resources"] | undefined;
	grantedSlots: string[];
	liveChannelKey?: string;
	fileOnly: boolean;
	getKnownRevision: (outputId: string) => number | undefined;
};

export function useAppRuntimeBridge({
	context,
	callServer,
	operations,
	appRevisionId,
	drafts,
	patchOutput,
	readOutputChanges,
	resourceRows,
	grantedSlots,
	getKnownRevision,
	liveChannelKey,
	fileOnly,
}: AppRuntimeBridgeOptions) {
	const {
		workspaceId,
		gadget: { id: gadgetId },
	} = context;
	const queryClient = useQueryClient();
	const listRefresh = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	useEffect(() => () => clearTimeout(listRefresh.current), []);
	const placedIn = useRef<string | null>(null);
	const brandSends = useRef(sendKeys());
	useEffect(
		() => () => {
			if (placedIn.current && liveChannelKey)
				outputLiveChannel(liveChannelKey)?.place(placedIn.current, null);
		},
		[liveChannelKey],
	);

	return useCallback(
		(method: unknown, args: unknown) =>
			handleAppRuntimeCall(
				{
					context,
					callServer,
					uploadWorkspacePhoto:
						fileOnly || appRevisionId
							? undefined
							: async (file) => {
									const { uploadWorkspaceFile } =
										await import("@/lib/workspace-file-upload");
									const { outputId } = await uploadWorkspaceFile(
										workspaceId,
										file,
										undefined,
										{ document: true, failWhenOffline: true },
									);
									if (!outputId)
										throw new Error("Photo could not be saved to Files.");
									return outputId;
								},
					readPlatformCostMargin: (input) =>
						osApi.billing.getPlatformCostMargin(input),
					goalCheckIn: fileOnly
						? undefined
						: {
								list: async (offset) => {
									const { data, pagination } = await osApi.tediObjectives.list({
										status: "active",
										limit: 24,
										offset,
									});
									return {
										goals: data.map(({ id, title, metric }) => ({
											id,
											title,
											metric,
										})),
										previousOffset:
											offset > 0
												? Math.max(0, offset - pagination.limit)
												: null,
										nextOffset: pagination.hasMore
											? offset + pagination.limit
											: null,
									};
								},
								save: appRevisionId
									? undefined
									: async (id, metricChange) => {
											const { title, metric } =
												await osApi.tediObjectives.update({ id, metricChange });
											void queryClient.invalidateQueries({
												queryKey: osQueryKeys.goals(),
											});
											return { id, title, metric };
										},
							},
					exportOutput: exportAppRuntimeOutput,
					replaceOutput: replaceAppRuntimeOutput,
					patchOutput,
					liveOutput: async ({ outputId, action, args }) => {
						const channel = liveChannelKey
							? outputLiveChannel(liveChannelKey)
							: undefined;
						if (action === "place") {
							const place = readOutputPlace(args.place);
							placedIn.current = place && outputId;
							channel?.place(outputId, place);
							return (channel?.people ?? []).filter(
								(person) => person.outputId === outputId,
							);
						}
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
						// The app is not trusted: read its request as the room would,
						// so a malformed one fails here instead of going unanswered.
						const frame = parseLiveClientFrame({
							...args,
							t: `live.${action}`,
							id: 0,
							outputId,
						});
						if (
							frame?.t !== "live.join" &&
							frame?.t !== "live.steps" &&
							frame?.t !== "live.saved"
						)
							throw new Error("The live document request is malformed.");
						const reply = await channel.request(frame);
						return reply.t === "live.state"
							? reply.view
							: { ok: reply.ok, version: reply.version };
					},
					readOutputChanges,
					readActivePeople:
						fileOnly || appRevisionId
							? undefined
							: async () => {
									const { organization } = await queryClient.fetchQuery(
										operationalContextQueryOptions(),
									);
									const people = [];
									let offset = 0;
									while (true) {
										const { data, pagination } =
											await osApi.members.listMembers({
												organizationId: organization.id,
												status: "active",
												limit: 100,
												offset,
											});
										people.push(
											...data.filter(({ kind }) => !kind || kind === "human"),
										);
										if (!pagination.hasMore) {
											// A server sees the person's sign-in id, which
											// can differ from their Tedix user id.
											const signIn = new Map(
												people.map((p) => [p.userId, p.descopeUserId]),
											);
											return activeMemberOptions(people).map((option) => ({
												...option,
												signInId: signIn.get(option.value) ?? option.value,
											}));
										}
										offset += pagination.limit;
									}
								},
					documentTasks:
						fileOnly || appRevisionId
							? undefined
							: {
									list: async (sourceDocumentId) => {
										const rows = await readDocumentTasks(
											workspaceId,
											sourceDocumentId,
										);
										const tasks = rows.flatMap(({ id, title, metadata }) => {
											const key = metadata?.sourceDocumentTaskKey;
											return typeof key !== "string"
												? []
												: [
														{
															key,
															title,
															url: new URL(
																`/work/items/${id}`,
																window.location.origin,
															).href,
														},
													];
										});
										return {
											sourceUrl: new URL(
												`/outputs/${sourceDocumentId}`,
												window.location.origin,
											).href,
											tasks,
										};
									},
									create: async (input) => {
										const item = await osApi.workItems.create(input);
										void queryClient.invalidateQueries({
											queryKey: osQuery.workItems.list.key(),
										});
										return { id: item.id };
									},
									readLinked: async (sourceDocumentId, id) =>
										(
											await readDocumentTasks(workspaceId, sourceDocumentId, id)
										).map(({ id, version, title, description }) => ({
											id,
											version,
											title,
											description,
										})),
									updateLinked: async (input) => {
										await osApi.workItems.updateSpecification(input);
										void queryClient.invalidateQueries({
											queryKey: osQuery.workItems.key(),
										});
									},
								},
					coverageHandoff:
						fileOnly || appRevisionId
							? undefined
							: {
									options: async () => {
										const [{ organization }, viewer, portfolio] =
											await Promise.all([
												queryClient.fetchQuery(
													operationalContextQueryOptions(),
												),
												osApi.userProfile.getMine({}),
												queryClient.fetchQuery(projectPortfolioQueryOptions()),
											]);
										const { data } = await queryClient.fetchQuery(
											membersListQueryOptions({
												organizationId: organization.id,
												status: "active",
												limit: 100,
												offset: 0,
											}),
										);
										return {
											origin: window.location.origin,
											teammates: activeMemberOptions(
												data.filter(({ kind }) => !kind || kind === "human"),
												viewer.id,
											),
											projects: portfolio.data.map(({ project }) => ({
												value: project.id,
												label: project.name,
											})),
										};
									},
									send: async (input) => {
										const request = await osApi.workInteractions.create(input);
										void queryClient.invalidateQueries({
											queryKey: osQueryKeys.workInteractions(),
										});
										return request;
									},
								},
					saveReviewFile:
						fileOnly || appRevisionId
							? undefined
							: async ({ title, content, idempotencyKey }) => {
									const { output, revision } =
										await osApi.osWorkspaces.outputs.create({
											workspaceId,
											title,
											content,
											kind: content.kind,
											idempotencyKey,
										});
									void queryClient.invalidateQueries({
										queryKey: osQueryKeys.outputs(),
									});
									return { id: output.id, revisionId: revision.id };
								},
					findReviewRequest:
						fileOnly || appRevisionId
							? undefined
							: async ({ projectId, recipientId, sources }) => {
									const { data } = await osApi.workInteractions.listOutbox({
										projectId,
										kinds: ["question"],
										limit: 50,
									});
									return data.find(({ request, effectiveState }) => {
										const cited = request.metadata.decisionSources;
										return (
											effectiveState !== "cancelled" &&
											request.requestedFromType === "user" &&
											request.requestedFromId === recipientId &&
											request.metadata.recommendationWorkspaceId ===
												workspaceId &&
											Array.isArray(cited) &&
											cited.length === sources.length &&
											cited.every((source, index) => {
												const ref =
													SavedOutputDecisionSourceSchema.safeParse(
														source,
													).data;
												return (
													ref?.id === sources[index]?.id &&
													ref?.revisionId === sources[index]?.revisionId
												);
											})
										);
									})?.request.id;
								},
					askAgent: (input) =>
						askWorkspaceChat(workspaceId, { ...input, fromAppId: gadgetId }),
					agentStatus: (turnId) => askedTurnStatus(gadgetId, turnId),
					uploadOutputImage: async (input) =>
						(await osApi.osWorkspaces.outputs.uploadImage(input)).reference,
					readOutputImage: async (input) =>
						(await queryClient.fetchQuery(outputImageQueryOptions(input)))
							.dataUrl,
					workspaceBrand: {
						list: async () => {
							const items: Array<{ id: string; title: string }> = [];
							let offset: number | null = 0;
							while (offset !== null && items.length < 250) {
								const page = await osApi.osWorkspaces.outputs.list({
									workspaceId,
									kind: "presentation",
									limit: 50,
									offset,
								});
								items.push(
									...page.items.map(({ id, title }) => ({ id, title })),
								);
								offset = page.nextOffset;
							}
							return items;
						},
						save: async (title, deck) => {
							const { output } = await osApi.osWorkspaces.outputs.create(
								brandSends.current.keyed({
									workspaceId,
									title,
									kind: "presentation" as const,
									content: { kind: "presentation" as const, deck, slides: [] },
								}),
							);
							brandSends.current.saved();
							return output;
						},
					},
					workspaceLooks: {
						list: async () => {
							const page = await osApi.osWorkspaces.outputs.list({
								workspaceId,
								savedAs: "look",
								limit: 100,
							});
							return page.items.map(({ id, title }) => ({ id, title }));
						},
						save: async (input) =>
							(await osApi.osWorkspaces.outputs.duplicate(input)).output,
					},
					operations,
					appRevisionId,
					drafts,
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
					readReplyLink:
						fileOnly || appRevisionId
							? undefined
							: async () => {
									const links = await osApi.osShares.shares.list({
										resourceType: "gadget",
										resourceId: context.gadget.id,
									});
									if (links.guestRefusal) return null;
									return (
										links.items.find(
											(link) =>
												link.access === "anyone_with_link" &&
												link.role === "use" &&
												(link.policyMaxRole === null ||
													link.policyMaxRole === "use") &&
												link.revisionMode === "living" &&
												!link.revokedAt &&
												!link.disabledAt &&
												!link.stoppedByPrivateWorkspace &&
												(!link.expiresAt ||
													Date.parse(link.expiresAt) > Date.now()),
										)?.url ?? null
									);
								},
					resources: resourceRows ?? [],
					refreshResources: fileOnly
						? undefined
						: async () =>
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
					readOutputRevision: async (outputId, revision, _slot, fresh) => {
						const options = outputDetailQueryOptions(outputId);
						const cached = queryClient.getQueryData(options.queryKey);
						const detail = await queryClient.fetchQuery({
							...options,
							// Reuse the host's read on open. A local patch invalidates
							// it; a newer remote notice can also make it out of date.
							...(fresh ||
							(revision === undefined &&
								cached &&
								(getKnownRevision(outputId) ?? 0) >
									cached.currentRevision.revision)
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
			operations,
			appRevisionId,
			drafts,
			workspaceId,
			gadgetId,
			patchOutput,
			readOutputChanges,
			getKnownRevision,
			liveChannelKey,
			fileOnly,
		],
	);
}
