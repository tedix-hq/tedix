import officeEditorClientShas from "./office-editor-client-shas.json";

export const DOC_BLUEPRINT_VERSION = 146;
export const SHEET_BLUEPRINT_VERSION = 114;
export const SLIDES_BLUEPRINT_VERSION = 123;

export const OFFICE_EDITOR_VERSIONS = {
	document: DOC_BLUEPRINT_VERSION,
	sheet: SHEET_BLUEPRINT_VERSION,
	presentation: SLIDES_BLUEPRINT_VERSION,
} as const;

export function isKnownOfficeEditorClient(
	kind: keyof typeof officeEditorClientShas,
	sha256: string,
): boolean {
	return Object.values(officeEditorClientShas[kind]).includes(sha256);
}
