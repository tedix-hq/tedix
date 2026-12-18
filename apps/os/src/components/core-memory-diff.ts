import type {
	ListTediCoreMemoryVersionsOutputSchema,
	TediCoreMemory,
} from "@tedix/api-contract/schemas/tedi-memory";
import type * as z from "zod";

export type CoreVersions = z.infer<
	typeof ListTediCoreMemoryVersionsOutputSchema
>;
export type CoreVersion = CoreVersions["versions"][number];
type SectionKey = TediCoreMemory["sections"][number]["key"];

/**
 * The newest version that changed each section, from versions listed newest
 * first. A section untouched within the listed versions has no entry unless
 * the list reaches back to the very first version.
 */
export function sectionChanges(
	versions: readonly CoreVersion[],
): Partial<Record<SectionKey, CoreVersion>> {
	const changes: Partial<Record<SectionKey, CoreVersion>> = {};
	versions.forEach((version, index) => {
		const older = versions[index + 1];
		if (!older && version.version !== 1) return;
		for (const section of version.sections) {
			if (changes[section.key]) continue;
			const before =
				older?.sections.find((s) => s.key === section.key)?.text ?? "";
			if (before !== section.text) changes[section.key] = version;
		}
	});
	return changes;
}
