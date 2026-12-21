export function isVersionBehind(
	installed: string,
	latest: string,
): boolean | null {
	const pattern =
		/^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
	const current = pattern.exec(installed);
	const target = pattern.exec(latest);
	// npm's latest tag must point to a stable release before recommending it.
	if (!current || !target || target[4]) return null;
	for (const index of [1, 2, 3]) {
		const delta = Number(current[index]) - Number(target[index]);
		if (delta !== 0) return delta < 0;
	}
	return Boolean(current[4]);
}

export function productPackageVersions(manifest: string, dockerfile: string) {
	const catalog = JSON.parse(manifest).catalog as Record<string, string>;
	const runtime = Object.fromEntries(
		["emdash", "@emdash-cms/cloudflare"].map((name) => {
			if (!catalog[name]) throw new Error(`Missing runtime pin for ${name}`);
			return [name, catalog[name]];
		}),
	);
	const docs: Record<string, string> = {};
	for (const name of [
		"@cloudflare/create-nimbus-docs",
		"@cloudflare/nimbus-docs",
	]) {
		const version = dockerfile.match(
			new RegExp(`${name}@([0-9]+\\.[0-9]+\\.[0-9]+)`),
		)?.[1];
		if (!version) throw new Error(`Missing docs image pin for ${name}`);
		docs[name] = version;
	}
	return { runtime, docs };
}
