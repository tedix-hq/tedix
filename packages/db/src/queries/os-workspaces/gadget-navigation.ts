/**
 * Matches apps that open from OS navigation: a Work tab, the legacy board
 * flag, or a sidebar page. The viewer's Work app list reads only these.
 */
export function osGadgetHasWorkNavigation(manifest: string): boolean {
	const navigation = JSON.parse(manifest)?.navigation;
	return (
		navigation?.work === "deck" ||
		navigation?.work === "feed" ||
		navigation?.sidebar === "computers" ||
		navigation?.sidebar === "usage" ||
		navigation?.board === true ||
		navigation?.board === 1
	);
}
