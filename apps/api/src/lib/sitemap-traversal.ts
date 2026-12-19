const MAX_SITEMAP_DEPTH = 3;
const MAX_NESTED_SITEMAP_FETCHES = 50;

export function canFollowSitemapLinks(
	depth: number,
	visited: ReadonlySet<string>,
): boolean {
	// The root is depth zero and occupies one entry in the visited set.
	return (
		depth < MAX_SITEMAP_DEPTH && visited.size <= MAX_NESTED_SITEMAP_FETCHES
	);
}
