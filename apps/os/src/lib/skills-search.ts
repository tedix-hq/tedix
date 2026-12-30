import type { SearchSchemaInput } from "@tanstack/react-router";
import * as z from "zod/mini";

export const SKILLS_SECTION_IDS = [
	"skills",
	"schedules",
	"workflows",
	"coverage",
] as const;
export const SKILLS_PAGE_SIZE = 20;
export const SKILL_CATALOG_VIEWS = ["reusable", "lessons", "scripts"] as const;
export const SKILL_LIST_FILTERS = ["all", "archived", "low-quality"] as const;
export const SKILL_GROUPINGS = ["none", "folder"] as const;
export type SkillsSection = (typeof SKILLS_SECTION_IDS)[number];

export const SKILLS_SECTIONS: readonly { id: SkillsSection; label: string }[] =
	[
		{ id: "skills", label: "Skills" },
		{ id: "schedules", label: "Schedules" },
		{ id: "workflows", label: "Workflows" },
		{ id: "coverage", label: "Apps in skills" },
	];

export const skillsSearchSchema = z.object({
	section: z.catch(z.enum(SKILLS_SECTION_IDS), "skills"),
	q: z.catch(z.string().check(z.maxLength(120)), ""),
	page: z.catch(z.int().check(z.minimum(1)), 1),
	showArchived: z.catch(z.boolean(), false),
	catalogView: z.catch(z.enum(SKILL_CATALOG_VIEWS), "reusable"),
	filter: z.catch(z.enum(SKILL_LIST_FILTERS), "all"),
	groupBy: z.catch(z.enum(SKILL_GROUPINGS), "none"),
});

export type SkillsSearch = z.infer<typeof skillsSearchSchema>;

export function validateSkillsSearch(
	search: Partial<SkillsSearch> & SearchSchemaInput,
): SkillsSearch {
	return skillsSearchSchema.parse(search);
}

export function skillArchiveFilter(search: SkillsSearch) {
	return search.filter === "archived"
		? { lifecycleState: "archived" as const }
		: { excludeArchived: !search.showArchived };
}
