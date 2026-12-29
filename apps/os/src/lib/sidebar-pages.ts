import type { OsSidebarPage } from "@tedix/api-contract/schemas/os-gadgets";

/**
 * How each sidebar page frames its app. `sections` lists the address
 * segments after the page (/computers/limits); the page alone opens the
 * app's first section.
 */
export const SIDEBAR_PAGES = {
	computers: {
		sections: ["limits"],
		width: "full",
		failureTitle: "Computers unavailable",
	},
	usage: {
		sections: ["budgets", "details"],
		width: "full",
		failureTitle: "Usage unavailable",
	},
} as const satisfies Record<
	OsSidebarPage,
	{ sections: readonly string[]; width: "full" | "md"; failureTitle: string }
>;

/** The sidebar page an address names, or null when it names none. */
export function sidebarPageAt(
	page: string,
	section: string | undefined,
): OsSidebarPage | null {
	if (!isSidebarPage(page)) return null;
	const sections: readonly string[] = SIDEBAR_PAGES[page].sections;
	if (section !== undefined && !sections.includes(section)) return null;
	return page;
}

function isSidebarPage(page: string): page is OsSidebarPage {
	return Object.hasOwn(SIDEBAR_PAGES, page);
}
