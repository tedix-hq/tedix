import {
	READ_OBSERVATION_META_KEY,
	type DocsFileObservationReceipt,
} from "@tedix/mcp-shared/read-observation-receipt";
import type { McpServer } from "@tedix/mcp-shared/server";
import * as z from "zod";
import {
	commitDocsChange,
	getDocsDiff,
	getDocsFile,
	listDocsFiles,
	proposeDocsChange,
} from "./authoring";
import { queueBuild } from "./queue-build";
import {
	createChange,
	getBuild,
	getChange,
	listChanges,
	markChangeCommitted,
	setChangePreview,
	syncChangeValidation,
} from "./registry";
import {
	errorResult,
	ownedSite,
	requireToolScope,
	result,
	runTool,
	schema,
	type DocsToolContext,
} from "./tool-context";
import type { DocsChange, DocsSite } from "./types";

async function ownedChange(
	ctx: DocsToolContext,
	changeId: string,
): Promise<{ change: DocsChange; site: DocsSite }> {
	const change = await getChange(ctx.env, changeId);
	if (!change) throw new Error("Documentation change not found");
	const site = await ownedSite(ctx, change.siteId);
	return {
		change: await syncChangeValidation(ctx.env, change),
		site,
	};
}

export function registerAuthoringTools(
	server: McpServer,
	ctx: DocsToolContext,
) {
	server.registerTool(
		"list_docs_files",
		{
			title: "List Documentation Files",
			description:
				"List Markdown and MDX files in the site's configured public content root.",
			inputSchema: schema(z.object({ siteId: z.string().uuid() })),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async ({ siteId }: { siteId: string }) =>
			runTool(ctx, "list_docs_files", async () =>
				listDocsFiles(ctx.env, await ownedSite(ctx, siteId)),
			),
	);

	server.registerTool(
		"get_docs_file",
		{
			title: "Get Documentation File",
			description:
				"Read a Markdown or MDX file from the configured public content root.",
			inputSchema: schema(
				z.object({ siteId: z.string().uuid(), path: z.string().min(1) }),
			),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async ({ siteId, path }: { siteId: string; path: string }) => {
			try {
				requireToolScope(ctx, "get_docs_file");
				const site = await ownedSite(ctx, siteId);
				const file = await getDocsFile(ctx.env, site, path);
				const receipt: DocsFileObservationReceipt = {
					version: 1,
					kind: "docs_file_observation",
					receiptId: crypto.randomUUID(),
					provider: { appSlug: "docs", toolName: "get_docs_file" },
					resource: {
						organizationSlug: ctx.orgSlug,
						siteId: site.id,
						path: file.path,
					},
					evidence: {
						contentSha256: file.contentSha256,
						byteLength: file.byteLength,
						observedGitRevision: file.revision,
					},
					observedAt: new Date().toISOString(),
				};
				return result(file, { [READ_OBSERVATION_META_KEY]: receipt });
			} catch (error) {
				return errorResult(error);
			}
		},
	);

	server.registerTool(
		"propose_docs_change",
		{
			title: "Propose Documentation Change",
			description:
				"Create a reviewable Git branch containing one Markdown or MDX change. The public branch and live site are not modified.",
			inputSchema: schema(
				z.object({
					siteId: z.string().uuid(),
					proposalId: z.string().uuid().optional(),
					path: z.string().min(1),
					content: z.string(),
					message: z.string().min(1).max(200),
					expectedRevision: z
						.string()
						.regex(/^[a-f0-9]{40,64}$/i)
						.optional(),
				}),
			),
			annotations: { openWorldHint: true },
		},
		async (input: {
			siteId: string;
			proposalId?: string;
			path: string;
			content: string;
			message: string;
			expectedRevision?: string;
		}) =>
			runTool(ctx, "propose_docs_change", async () => {
				const site = await ownedSite(ctx, input.siteId);
				const changeId = input.proposalId ?? crypto.randomUUID();
				const existing = await getChange(ctx.env, changeId);
				if (existing) {
					if (existing.siteId !== site.id) {
						throw new Error("Proposal ID belongs to another site");
					}
					return { change: existing, idempotent: true };
				}
				const proposed = await proposeDocsChange(ctx.env, site, {
					changeId,
					content: input.content,
					expectedRevision: input.expectedRevision,
					message: input.message,
					path: input.path,
				});
				const change = await createChange(ctx.env, {
					id: changeId,
					siteId: site.id,
					path: input.path,
					message: input.message.trim(),
					baseRevision: proposed.baseRevision,
					proposalBranch: proposed.proposalBranch,
					proposalRevision: proposed.proposalRevision,
					contentSha256: proposed.contentSha256,
					proposedBy: ctx.actor,
				});
				return { change, diff: proposed.diff };
			}),
	);

	server.registerTool(
		"validate_docs_change",
		{
			title: "Validate Documentation Change",
			description:
				"Build a private documentation preview from a proposal branch. This never changes the public branch or live site.",
			inputSchema: schema(z.object({ changeId: z.string().uuid() })),
			annotations: { openWorldHint: true },
		},
		async ({ changeId }: { changeId: string }) =>
			runTool(ctx, "validate_docs_change", async () => {
				const { change, site } = await ownedChange(ctx, changeId);
				if (change.status === "committed" || change.status === "rejected") {
					throw new Error(`Documentation change is ${change.status}`);
				}
				if (change.status === "validating" && change.previewBuildId) {
					return {
						change,
						build: await getBuild(ctx.env, change.previewBuildId),
						idempotent: true,
					};
				}
				const queued = await queueBuild(ctx, {
					site,
					sourceBranch: change.proposalBranch,
					proposalId: change.id,
				});
				const updated = await setChangePreview(ctx.env, {
					changeId: change.id,
					buildId: queued.build.id,
				});
				return { ...queued, change: updated };
			}),
	);

	server.registerTool(
		"list_docs_changes",
		{
			title: "List Documentation Changes",
			description: "List recent Git-backed documentation proposals for a site.",
			inputSchema: schema(z.object({ siteId: z.string().uuid() })),
			annotations: { readOnlyHint: true },
		},
		async ({ siteId }: { siteId: string }) =>
			runTool(ctx, "list_docs_changes", async () => {
				await ownedSite(ctx, siteId);
				const changes = await listChanges(ctx.env, siteId);
				return {
					changes: await Promise.all(
						changes.map((change) => syncChangeValidation(ctx.env, change)),
					),
				};
			}),
	);

	server.registerTool(
		"get_docs_change",
		{
			title: "Get Documentation Change",
			description:
				"Get one Git-backed documentation proposal and validation state.",
			inputSchema: schema(z.object({ changeId: z.string().uuid() })),
			annotations: { readOnlyHint: true },
		},
		async ({ changeId }: { changeId: string }) =>
			runTool(ctx, "get_docs_change", async () => ({
				change: (await ownedChange(ctx, changeId)).change,
			})),
	);

	server.registerTool(
		"get_docs_diff",
		{
			title: "Get Documentation Diff",
			description: "Read the bounded Git diff for a documentation proposal.",
			inputSchema: schema(z.object({ changeId: z.string().uuid() })),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async ({ changeId }: { changeId: string }) =>
			runTool(ctx, "get_docs_diff", async () => {
				const { change, site } = await ownedChange(ctx, changeId);
				return { change, ...(await getDocsDiff(ctx.env, site, change)) };
			}),
	);

	server.registerTool(
		"commit_docs_change",
		{
			title: "Commit Documentation Change",
			description:
				"Fast-forward a successfully validated proposal onto the configured public branch. A separate preview build and publish action are still required.",
			inputSchema: schema(z.object({ changeId: z.string().uuid() })),
			annotations: { destructiveHint: true, openWorldHint: true },
		},
		async ({ changeId }: { changeId: string }) =>
			runTool(ctx, "commit_docs_change", async () => {
				const { change, site } = await ownedChange(ctx, changeId);
				const committed = await commitDocsChange(ctx.env, site, change);
				return {
					change: await markChangeCommitted(ctx.env, {
						changeId,
						revision: committed.revision,
						actor: ctx.actor,
					}),
				};
			}),
	);
}
