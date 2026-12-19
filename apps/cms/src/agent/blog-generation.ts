import type { McpServer } from "@tedix/mcp-shared/server";
import type { AppBindings } from "../types";
import { generateBlogPost, slugify } from "./blog-generation-model";
import { GenerateBlogPostInput } from "./blog-generation-schema";
import { markdownToPortableText } from "./blog-portable-text";
import { callCmsRest } from "./cms-proxy-rest";
import type { CmsProxyContext } from "./cms-proxy-runtime";
import { unwrapCmsToolResult } from "./tool-result";

type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	structuredContent?: unknown;
	isError?: true;
};

interface BlogGenerationContext {
	cms: CmsProxyContext;
	generateModel: AppBindings["API_SERVICE"]["generateCmsModel"];
}

export function registerBlogGenerationTool(
	server: McpServer,
	ctx: BlogGenerationContext,
): void {
	server.registerTool(
		"generate_blog_post_ai",
		{
			title: "Generate Blog Post",
			description:
				"Generate a GEO/AEO-oriented blog post with the organization's configured model. Optionally creates a full draft in this tenant CMS and writes native Emdash SEO metadata.",
			// MCP SDK 1.29 accepts Zod v4 at runtime but its types reject this schema.
			inputSchema: GenerateBlogPostInput as any,
		},
		async (rawArgs: unknown) => {
			const args = GenerateBlogPostInput.parse(rawArgs);
			try {
				const generated = await generateBlogPost(
					(request) => ctx.generateModel(request),
					ctx.cms.orgSlug,
					args,
				);
				const slug = args.slug?.trim() ? slugify(args.slug) : generated.slug;
				const seoTitle = args.seoTitle?.trim() || generated.title;
				const seoDescription =
					args.seoDescription?.trim() || generated.metaDescription;

				if (!args.createDraft) {
					return jsonResult({
						...generated,
						slug,
						seo: {
							title: seoTitle,
							description: seoDescription,
							canonical: args.canonical,
						},
					});
				}

				const draftContent = markdownToPortableText(generated.content);
				const createResult = await callCmsRest(ctx.cms, "content_create", {
					collection: args.collection,
					slug,
					status: args.status,
					locale: args.locale,
					data: {
						title: generated.title,
						excerpt: seoDescription,
						content: draftContent.blocks,
					},
				});
				if (createResult.isError) return createResult;

				const created = unwrapCmsToolResult(
					createResult,
					"CMS blog generation",
				);
				const contentId = findContentId(created) ?? slug;
				const updateResult = await callCmsRest(ctx.cms, "content_update", {
					collection: args.collection,
					id: contentId,
					seo: {
						title: seoTitle,
						description: seoDescription,
						canonical: args.canonical,
					},
				});

				if (updateResult.isError) {
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify(
									{
										ok: false,
										error: "Draft was created, but SEO update failed.",
										createResult: created,
										seoUpdateError: updateResult.content[0]?.text,
										generated: { ...generated, slug },
									},
									null,
									2,
								),
							},
						],
						isError: true as const,
					};
				}

				return jsonResult({
					ok: true,
					org: ctx.cms.orgSlug,
					collection: args.collection,
					id: contentId,
					status: args.status,
					slug,
					seoPersisted: true,
					generated: { ...generated, slug },
					createResult: created,
					seoUpdateResult: unwrapCmsToolResult(
						updateResult,
						"CMS blog generation",
					),
				});
			} catch (err) {
				return errorResult(err instanceof Error ? err.message : String(err));
			}
		},
	);
}

function findContentId(value: unknown): string | undefined {
	if (!value || typeof value !== "object") return undefined;
	const record = value as Record<string, unknown>;
	for (const keyName of ["id", "contentId"]) {
		const candidate = record[keyName];
		if (typeof candidate === "string" && candidate.length > 0) return candidate;
	}
	for (const keyName of ["data", "item", "content"]) {
		const nested = findContentId(record[keyName]);
		if (nested) return nested;
	}
	return undefined;
}

function jsonResult(value: unknown): ToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
	};
}

function errorResult(message: string): ToolResult {
	return {
		content: [{ type: "text", text: `[ERROR] ${message}` }],
		isError: true,
	};
}
