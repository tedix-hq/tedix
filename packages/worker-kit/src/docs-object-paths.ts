export function candidateObjectPaths(pathname: string): string[] {
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return [];
	}
	if (decoded.includes("\0") || decoded.split("/").includes("..")) return [];
	const path = decoded.replace(/^\/+/, "");
	if (!path) return ["index.html"];
	if (path.endsWith("/")) return [`${path}index.html`];
	if (path.endsWith(".md")) {
		if (path === "index/index.md") return [path, "index.md"];
		if (!path.endsWith("/index.md")) {
			return [path, `${path.slice(0, -".md".length)}/index.md`];
		}
		return [path];
	}
	if (path.includes(".")) return [path];
	return [path, `${path}/index.html`];
}
