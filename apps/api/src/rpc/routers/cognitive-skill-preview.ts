/** Validation preview handler: renders a skill without saving it. */

import { skillSlug } from "@tedix/api-contract/utils/skill-slug";
import { getAppById } from "@tedix/db/queries/app-records";
import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-lookups";
import { resolveToolSlugsForApp } from "@tedix/db/queries/cognitive/skill-tool-metadata";
import { validateSkillInput } from "@tedix/db/queries/cognitive/skill-validation";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import {
	coerceArray,
	MCP_TOOLS_METADATA_KEY,
	mergeToolSlugsFromInputAndMetadata,
	stripSkillFrontmatter,
} from "./cognitive-skill-normalization";
import { resolveAppId } from "./cognitive-skill-shared";
import { authedSkills, sha256Digest } from "./cognitive-shared";

export const skillsPreview = authedSkills.preview
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		// Resolve appId (from appId or appSlug)
		const resolvedAppId = await resolveAppId(context, input);

		// If updating an existing skill, hydrate fallback values from the stored row.
		const existing = input.id
			? await getSkillEntry(context.db, input.id, orgId)
			: input.slug
				? await getSkillEntryBySlug(context.db, orgId, input.slug)
				: null;
		if ((input.id || input.slug) && !existing) {
			throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		}

		const scopeAppId = resolvedAppId ?? existing?.appId ?? null;

		const effectiveContent = input.content ?? existing?.content ?? "";
		const { allToolSlugs, metadataToolSlugs } =
			mergeToolSlugsFromInputAndMetadata({
				toolSlugs: input.toolSlugs,
				content: effectiveContent,
			});

		// Guard: explicit toolSlugs requires an app scope. Frontmatter metadata
		// remains previewable without a scope and is surfaced as a warning.
		if (input.toolSlugs?.length && !scopeAppId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"toolSlugs requires appId or appSlug for resolution scope",
			);
		}

		// Effective draft (input overrides existing for previewed updates).
		const effective = {
			title: input.title ?? existing?.title ?? "",
			description: input.description ?? existing?.description ?? undefined,
			summary: input.summary ?? existing?.summary ?? undefined,
			content: effectiveContent,
			files:
				input.files ??
				(existing?.files as Record<string, string> | undefined) ??
				null,
		};

		// Always validate (preview returns issues; never throws).
		const validation = await validateSkillInput(
			context.db,
			{
				title: effective.title,
				description: effective.description,
				summary: effective.summary,
				content: effective.content,
				files: effective.files,
				toolSlugs: allToolSlugs,
				metadataToolSlugs,
				mcpAppBindings: existing?.mcpAppBindings,
				organizationId: existing?.organizationId,
			},
			scopeAppId,
		);

		// Compute slug — prefer existing slug on update, else slugify title.
		const slug = existing?.slug ?? skillSlug(effective.title) ?? "";

		// Resolve toolSlugs → UUIDs and merge with explicit toolIds (and existing).
		const explicitToolIds = coerceArray(input.toolIds) ?? [];
		const baseToolIds: string[] =
			input.toolIds !== undefined
				? explicitToolIds
				: ((existing?.toolIds as string[] | null | undefined) ?? []);
		const slugToolIds: string[] = [];
		if (allToolSlugs.length && scopeAppId) {
			const { resolvedIds } = await resolveToolSlugsForApp(
				context.db,
				scopeAppId,
				allToolSlugs,
			);
			slugToolIds.push(...resolvedIds);
		}
		const resolvedToolIds = [...new Set([...baseToolIds, ...slugToolIds])];

		// Resolve appSlug for skill:// URI (input.appSlug → fetched app slug).
		let appSlug: string | null = input.appSlug ?? null;
		if (!appSlug && scopeAppId) {
			const app = await getAppById(context.db, scopeAppId);
			appSlug = app?.slug ?? null;
		}

		const skillUri = appSlug
			? `skill://${appSlug}/${slug}/SKILL.md`
			: `skill://${slug}/SKILL.md`;

		// Build frontmatter object (matches mcp/tool-registration rendering).
		const description =
			effective.description || effective.summary || effective.title || slug;
		const tags = coerceArray(input.tags) ?? existing?.tags ?? [];
		const audience = input.audience ?? existing?.audience ?? ["assistant"];
		const revision = (existing?.revision ?? 0) + 1;
		const provenance = `${appSlug ?? "tedix"}.mcp.tedix.dev`;

		const frontmatter: Record<string, unknown> = {
			name: slug,
			description,
			...(effective.title ? { title: effective.title } : {}),
			...(effective.summary && effective.summary !== description
				? { summary: effective.summary }
				: {}),
			version: revision,
			...(tags.length ? { tags } : {}),
			...(resolvedToolIds.length ? { tools: resolvedToolIds } : {}),
			...(allToolSlugs.length
				? {
						metadata: {
							[MCP_TOOLS_METADATA_KEY]: allToolSlugs,
						},
					}
				: {}),
			...(audience.length ? { audience } : {}),
			provenance,
		};

		// Render YAML (mirrors tool-registration.ts inline list format).
		const fmLines = [
			"---",
			`name: ${slug}`,
			`description: ${JSON.stringify(description)}`,
		];
		if (effective.title)
			fmLines.push(`title: ${JSON.stringify(effective.title)}`);
		if (effective.summary && effective.summary !== description)
			fmLines.push(`summary: ${JSON.stringify(effective.summary)}`);
		fmLines.push(`version: ${revision}`);
		if (tags.length)
			fmLines.push(
				`tags: [${tags.map((tag) => JSON.stringify(tag)).join(", ")}]`,
			);
		if (resolvedToolIds.length)
			fmLines.push(
				`tools: [${resolvedToolIds
					.map((toolId) => JSON.stringify(toolId))
					.join(", ")}]`,
			);
		if (allToolSlugs.length) {
			fmLines.push("metadata:");
			fmLines.push(
				`  ${JSON.stringify(MCP_TOOLS_METADATA_KEY)}: [${allToolSlugs
					.map((tool) => JSON.stringify(tool))
					.join(", ")}]`,
			);
		}
		if (audience.length)
			fmLines.push(
				`audience: [${audience
					.map((audienceItem) => JSON.stringify(audienceItem))
					.join(", ")}]`,
			);
		fmLines.push(`provenance: ${provenance}`);
		fmLines.push("---");
		const skillBody = stripSkillFrontmatter(effective.content);
		const skillMd = `${fmLines.join("\n")}\n\n${skillBody}`;

		const indexEntry = {
			url: skillUri,
			digest: await sha256Digest(skillMd),
			frontmatter,
		};

		// A preview of an existing skill delivers its stored body.
		if (existing) await markRowsRead(context.db, orgId, "skill", [existing.id]);
		return {
			valid: validation.valid,
			errors: validation.errors,
			warnings: validation.warnings,
			rendered: {
				slug,
				skillUri,
				frontmatter,
				skillMd,
				indexEntry,
				resolvedToolIds,
				...(input.files ? { files: input.files } : {}),
			},
		};
	});
