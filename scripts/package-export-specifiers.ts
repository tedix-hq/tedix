export function exportKeyForSpecifier(
	packageName: string,
	specifier: string,
): string {
	return specifier === packageName
		? "."
		: `.${specifier.slice(packageName.length)}`;
}

function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/(^|[^:])\/\/.*$/gm, "$1");
}

export function importedSpecifiers(source: string): string[] {
	const withoutComments = stripComments(source);
	const out = new Set<string>();
	const staticImportExport =
		/\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?["']([^"']+)["']/g;
	const dynamicImport = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
	for (const match of withoutComments.matchAll(staticImportExport)) {
		if (match[1]) out.add(match[1]);
	}
	for (const match of withoutComments.matchAll(dynamicImport)) {
		if (match[1]) out.add(match[1]);
	}
	return [...out].sort();
}
