import { appDraftsFrom } from "@/lib/app-runtime-drafts";
import { useQueryClient } from "@tanstack/react-query";
import { osAppRuntimeContract } from "@tedix/api-contract/contracts/os-app-runtime";
import { webMcpResult } from "@tedix/webmcp-core/model-context";
import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import {
	contractInputSchema,
	deriveToolSchema,
} from "@/lib/webmcp/derive-schema";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import { toWebMcpFailure } from "@/components/webmcp-execute";

export function buildAppEditTools(
	workspaceId: string,
	conversationId: string,
	onProposed: () => Promise<unknown>,
): WebMcpToolDef[] {
	const deepLink = `/workspace/${workspaceId}`;
	return [
		{
			name: "read_app_files",
			description:
				"Read this chat's pending app files, or its committed revision, manifest and files using an id from list_workspace_apps or the selected workpiece. The returned revision is the app version; manifest config.version is only a settings format number.",
			annotations: { readOnlyHint: true, untrustedContentHint: true },
			inputSchema: {
				type: "object",
				properties: {
					gadgetId: {
						type: "string",
						description: "The runtime app id in this workspace.",
					},
				},
				required: ["gadgetId"],
				additionalProperties: false,
			},
			execute: async (args) => {
				try {
					const { osApi } = await import("@/lib/api");
					const scope = { workspaceId, gadgetId: String(args.gadgetId) };
					const { gadget, currentRevision } =
						await osApi.osWorkspaces.gadgets.get(scope);
					if (!currentRevision) throw new Error("App has no revision");
					const pending = await osApi.osWorkspaces.collaboration.list({
						workspaceId,
						documentType: "gadget",
						documentId: scope.gadgetId,
						sourceKind: "chat",
						sourceId: conversationId,
						statuses: ["open", "accepted"],
						limit: 2,
					});
					const drafts = appDraftsFrom(pending.items);
					if (drafts.length > 1 || pending.truncated)
						throw new Error(
							"Review the existing app drafts before editing again",
						);
					const draft = drafts[0];
					let files = draft?.content.files ?? null;
					if (!draft) {
						const { loadAppRuntimeCode } =
							await import("@/lib/app-runtime-code-store");
						const { code } = await loadAppRuntimeCode((knownFilesSha256) =>
							osApi.osWorkspaces.gadgets.getCode({
								...scope,
								revisionId: currentRevision.id,
								knownFilesSha256,
							}),
						);
						files = code?.files ?? null;
					}
					return webMcpResult(
						{
							gadgetId: gadget.id,
							name: gadget.name,
							status: gadget.status,
							revision:
								draft?.proposal.baseRevision ?? currentRevision.revision,
							revisionId: draft?.proposal.baseRevisionId ?? currentRevision.id,
							proposalId: draft?.proposal.id,
							sequence: draft?.proposal.sequence,
							manifest: draft?.content.manifest ?? currentRevision.manifest,
							files,
						},
						deepLink,
					);
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
		{
			name: "propose_app_edit",
			description:
				"Propose exact text replacements after reading the app files, using the latest proposalId and sequence as expectedSequence for a pending draft. Saves a draft for Preview and Accept; the live app keeps running.",
			annotations: { readOnlyHint: false, consequentialHint: true },
			inputSchema: deriveToolSchema(
				contractInputSchema(osAppRuntimeContract.proposeEdit),
				{
					pick: [
						"gadgetId",
						"expectedRevisionId",
						"proposalId",
						"expectedSequence",
						"edits",
					],
					override: {
						gadgetId: {
							description: "The runtime app id in this workspace.",
						},
						expectedRevisionId: {
							description: "The revisionId returned by read_app_files.",
						},
						proposalId: {
							description:
								"The pending proposalId from the latest read; omit for the first edit.",
						},
						expectedSequence: {
							description:
								"The pending sequence from the latest read; omit for the first edit.",
						},
					},
				},
			),
			execute: async (args) => {
				try {
					const { osApi } = await import("@/lib/api");
					const result = await osApi.osAppRuntime.proposeEdit({
						workspaceId,
						conversationId,
						gadgetId: String(args.gadgetId),
						expectedRevisionId: String(args.expectedRevisionId),
						...(typeof args.proposalId === "string"
							? { proposalId: args.proposalId }
							: {}),
						...(typeof args.expectedSequence === "number"
							? { expectedSequence: args.expectedSequence }
							: {}),
						edits: args.edits as Array<{
							path: string;
							before: string;
							after: string;
						}>,
					});
					await onProposed();
					return webMcpResult(
						{
							proposalId: result.proposal.id,
							status: result.proposal.status,
							sequence: result.proposal.sequence,
							next: "Open Edit in the app to preview and accept or reject it.",
						},
						deepLink,
					);
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
	];
}

export function useAppEditTools(
	workspaceId: string | null,
	conversationId: string | null,
) {
	const queryClient = useQueryClient();
	const build = () =>
		workspaceId && conversationId
			? buildAppEditTools(workspaceId, conversationId, async () => {
					const { osQueryKeys } = await import("@/lib/os-query-options");
					await queryClient.invalidateQueries({
						queryKey: osQueryKeys.collaborationProposals(),
					});
				})
			: [];
	useWebMcpTools("app-edit", build, [workspaceId, conversationId, queryClient]);
}
