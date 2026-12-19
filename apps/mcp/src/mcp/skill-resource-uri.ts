import { computeSkillPath, type SkillDocumentEntry } from "./skill-document";

export function findSkillResource(
	skillIndex: ReadonlyMap<string, SkillDocumentEntry>,
	servingAppSlug: string | null,
	skillName: string | undefined,
	appSlug: string | null = null,
): SkillDocumentEntry | undefined {
	return Array.from(skillIndex.values()).find(
		(s) =>
			(s.slug ?? s.id) === skillName &&
			(s.appSlugOverride
				? s.appSlugOverride === (appSlug ?? servingAppSlug)
				: appSlug === null || appSlug === servingAppSlug),
	);
}

export function resolveSkillFilePath(
	skillIndex: ReadonlyMap<string, SkillDocumentEntry>,
	servingAppSlug: string | null,
	skillName: string,
	appSlug: string | null,
	filePath: string,
) {
	// The SDK can route app-scoped URIs to the flat template.
	if (!appSlug) {
		const directHit = findSkillResource(skillIndex, servingAppSlug, skillName);
		const slash = filePath.indexOf("/");
		if (!directHit && slash !== -1) {
			const candidateSkill = filePath.slice(0, slash);
			const recovered = Array.from(skillIndex.values()).find(
				(s) =>
					(s.slug ?? s.id) === candidateSkill &&
					s.appSlugOverride === skillName,
			);
			if (recovered) {
				return {
					appSlug: skillName,
					skillName: candidateSkill,
					filePath: filePath.slice(slash + 1),
				};
			}
		}
	} else if (
		!findSkillResource(skillIndex, servingAppSlug, skillName, appSlug)
	) {
		// A flat skill's nested file can also match the app-scoped template.
		const flat = Array.from(skillIndex.values()).find(
			(s) =>
				(s.slug ?? s.id) === appSlug &&
				computeSkillPath(s, servingAppSlug) === appSlug,
		);
		if (flat) {
			return {
				appSlug: null,
				skillName: appSlug,
				filePath: `${skillName}/${filePath}`,
			};
		}
	}
	return { appSlug, skillName, filePath };
}

export function resolveSkillDirectoryUri(
	uri: string,
	skillIndex: ReadonlyMap<string, SkillDocumentEntry>,
	servingAppSlug: string | null,
) {
	let parsed: URL;
	try {
		parsed = new URL(uri);
	} catch {
		throw new Error("Invalid URI");
	}
	if (parsed.protocol !== "skill:") {
		throw new Error("Only skill:// directory URIs are supported");
	}
	const segments = [
		parsed.hostname,
		...parsed.pathname.split("/").filter(Boolean),
	].filter(Boolean);
	if (segments.length < 1 || segments[0] === "index.json") {
		throw new Error("Skill directory URI must include a skill name");
	}
	if (segments.at(-1) === "SKILL.md") {
		throw new Error("Skill directory URI must identify a directory");
	}

	let decodedSegments: string[];
	try {
		decodedSegments = segments.map(decodeURIComponent);
	} catch {
		throw new Error("Invalid URI");
	}

	const [first, second] = decodedSegments;
	const appSkill =
		second === undefined
			? undefined
			: Array.from(skillIndex.values()).find(
					(s) =>
						(s.slug ?? s.id) === second &&
						(s.appSlugOverride ?? servingAppSlug) === first,
				);
	return {
		parsed,
		skill: appSkill ?? findSkillResource(skillIndex, servingAppSlug, first),
		directoryPath: decodedSegments.slice(appSkill ? 2 : 1).join("/"),
	};
}
