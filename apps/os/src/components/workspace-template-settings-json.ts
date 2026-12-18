export function templatesText(templates: unknown): string {
	return JSON.stringify(templates, null, 2);
}

/** Parse the templates editor text; the error explains what to fix. */
export function parseTemplatesText(
	text: string,
):
	| { ok: true; templates: Record<string, unknown> }
	| { ok: false; message: string } {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		return {
			ok: false,
			message: `Templates are not valid JSON: ${error instanceof Error ? error.message : "check the syntax."}`,
		};
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return {
			ok: false,
			message: 'Templates must be a JSON object, such as { "files": {} }.',
		};
	return { ok: true, templates: value as Record<string, unknown> };
}
