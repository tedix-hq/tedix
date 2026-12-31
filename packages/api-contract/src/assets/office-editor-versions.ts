import officeEditorClientShas from "./office-editor-client-shas.json";

/**
 * An editor's version is the newest one recorded for its build. It is not
 * written down anywhere else, so changes to different editors share no line.
 */
const latest = (builds: Readonly<Record<string, string>>) =>
	Math.max(...Object.keys(builds).map(Number));

export const DOC_BLUEPRINT_VERSION = latest(officeEditorClientShas.document);
export const SHEET_BLUEPRINT_VERSION = latest(officeEditorClientShas.sheet);
export const SLIDES_BLUEPRINT_VERSION = latest(
	officeEditorClientShas.presentation,
);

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
