import type { AggregateTediEntry } from "./mcp/aggregate-tedis-shared";
import type { CallerIdentity } from "./mcp/server-context";

/** Configured peers must not determine whether a tedi can call its own skills. */
export function withSelfTediSkills(input: {
	entries: AggregateTediEntry[] | undefined;
	caller: CallerIdentity | undefined;
	organizationId: string | null | undefined;
}): AggregateTediEntry[] | undefined {
	const { entries, caller, organizationId } = input;
	const slug = caller?.selfSkillTediSlug;
	if (
		!entries ||
		caller?.authType !== "tedi" ||
		!caller.tediId ||
		!slug ||
		!organizationId ||
		caller.organizationId !== organizationId ||
		entries.some(
			(entry) =>
				entry.slug === slug ||
				(entry.namespace ?? entry.slug).replace(/[^a-zA-Z0-9_]/g, "_") ===
					slug.replace(/[^a-zA-Z0-9_]/g, "_"),
		)
	)
		return entries;
	return [
		...entries,
		{
			slug,
			tediId: caller.tediId,
			organizationId,
			runtimeKind: "agent",
			selfSkillsOnly: true,
		},
	];
}
