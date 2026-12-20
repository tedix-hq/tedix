import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-lookups";
import {
	type SkillValidationInput,
	validateSkillInput,
} from "@tedix/db/queries/cognitive/skill-validation";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { extractMcpToolMetadata } from "./cognitive-skill-normalization";

export async function getSkillWorkshopProposal(
	context: BaseContext,
	orgId: string,
	input: { id?: string; slug?: string },
): Promise<SkillEntry> {
	if (!input.id && !input.slug) {
		throw createError(ErrorCodes.BAD_REQUEST, "Either id or slug is required");
	}
	const existing = input.id
		? await getSkillEntry(context.db, input.id, orgId)
		: await getSkillEntryBySlug(context.db, orgId, input.slug!);
	if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
	if (!existing.tediId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Skill Workshop actions require a tedi-scoped proposal",
		);
	}
	return existing;
}

export function validateWorkshopProposal(
	context: BaseContext,
	existing: SkillEntry,
	revision?: {
		input: Pick<
			SkillValidationInput,
			"title" | "description" | "summary" | "content" | "files"
		>;
		appId: string | null;
		toolSlugs: string[];
		metadataToolSlugs: string[];
	},
) {
	const input = revision?.input;
	const content = input?.content ?? existing.content;
	const metadataToolSlugs =
		revision?.metadataToolSlugs ?? extractMcpToolMetadata(content);
	return validateSkillInput(
		context.db,
		{
			title: input?.title ?? existing.title,
			description: input?.description ?? existing.description ?? undefined,
			summary: input?.summary ?? existing.summary ?? undefined,
			content,
			files: input?.files ?? existing.files ?? null,
			toolSlugs: revision?.toolSlugs ?? metadataToolSlugs,
			metadataToolSlugs,
		},
		revision ? revision.appId : (existing.appId ?? null),
	);
}
