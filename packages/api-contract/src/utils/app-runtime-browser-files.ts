/** Browser sources only; server modules and builder notes never leave the API. */
export function appRuntimeBrowserFiles(
	files: Record<string, string>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(files).filter(
			([name]) =>
				name !== "server.js" && name !== "server.ts" && name !== "README.md",
		),
	);
}
