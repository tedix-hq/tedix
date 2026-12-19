import { OS_PAGES, type OsPage } from "./os-pages";
import { isSettingsPageId, SETTINGS_PAGES } from "./os-settings-pages";

export function osPageParents(page: OsPage): OsPage[] {
	const parent = OS_PAGES.find((candidate) => candidate.id === page.parentId);
	return parent ? [...osPageParents(parent), page] : [page];
}

export function matchOsPage(pathname: string):
	| {
			page: OsPage;
			params: Record<string, string>;
	  }
	| undefined {
	const segments = pathname.replace(/\/$/, "").split("/");
	const matches = OS_PAGES.flatMap((page) => {
		const pattern = page.path.replace(/\/$/, "").split("/");
		if (pattern.length !== segments.length) return [];
		const params: Record<string, string> = {};
		for (const [index, part] of pattern.entries()) {
			if (part.startsWith("$")) {
				if (!segments[index]) return [];
				params[part.slice(1)] = segments[index]!;
			} else if (part !== segments[index]) return [];
		}
		const section = params.section;
		return [
			{
				page:
					page.id === "account-settings-section" &&
					section &&
					isSettingsPageId(section)
						? { ...page, label: SETTINGS_PAGES[section].label }
						: page,
				params,
				specificity: pattern.filter((part) => !part.startsWith("$")).length,
			},
		];
	});
	return matches.sort((a, b) => b.specificity - a.specificity)[0];
}

export function osPagePath(
	page: OsPage,
	params: Record<string, string>,
): string | undefined {
	const missing = page.path
		.split("/")
		.some((part) => part.startsWith("$") && !params[part.slice(1)]);
	if (missing) return undefined;
	return page.path.replace(/\$([^/]+)/g, (_, key: string) => params[key]!);
}
