import { buildDocBlueprint } from "@tedix/api-contract/assets/doc-blueprint";
import {
	DOC_BLUEPRINT_VERSION,
	SHEET_BLUEPRINT_VERSION,
	SLIDES_BLUEPRINT_VERSION,
} from "@tedix/api-contract/assets/office-editor-versions";
import { buildSheetBlueprint } from "@tedix/api-contract/assets/sheet-blueprint";
import { buildSlidesBlueprint } from "@tedix/api-contract/assets/slides-blueprint";
import { AppRuntimeConfigSchema } from "@tedix/api-contract/schemas/os-app-runtime";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { canonicalDigest } from "../lib/blueprint-digest";

export const EDITORS = {
	document: {
		build: buildDocBlueprint,
		version: DOC_BLUEPRINT_VERSION,
		seed: "doc-blueprint-v1",
		slot: "doc",
		label: "Doc",
	},
	sheet: {
		build: buildSheetBlueprint,
		version: SHEET_BLUEPRINT_VERSION,
		seed: "sheet-blueprint-v1",
		slot: "sheet",
		label: "Sheet",
	},
	presentation: {
		build: buildSlidesBlueprint,
		version: SLIDES_BLUEPRINT_VERSION,
		seed: "slides-blueprint-v1",
		slot: "slides",
		label: "Slides",
	},
};

export type OutputEditorKind = keyof typeof EDITORS;

export function isOutputEditorKind(kind: string): kind is OutputEditorKind {
	return Object.hasOwn(EDITORS, kind);
}

export async function editorIdentity(
	organizationId: string,
	kind: OutputEditorKind,
	key: string,
) {
	const hash = await canonicalDigest([organizationId, EDITORS[kind].seed, key]);
	return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export function buildVersionedEditorBlueprint(
	kind: OutputEditorKind,
	slot?: string,
) {
	const editor = EDITORS[kind];
	const definition = editor.build(slot);
	const manifest = definition.gadgets[0]!.manifest;
	const config = AppRuntimeConfigSchema.parse(manifest.config);
	manifest.config = {
		...config,
		settings: {
			...config.settings,
			blueprintVersion: editor.version,
		},
	};
	return definition;
}

/**
 * The output kind a manifest edits as one of the reusable office editors:
 * its slot-granted read and replace operations, or the removed built-in
 * document editor's `settings.editor` marker.
 */
export function outputEditorKindOfManifest(
	manifest: OsGadgetManifest,
): OutputEditorKind | null {
	if (editorSettings(manifest.config?.settings)?.editor === "document-v2")
		return "document";
	const operations = new Set(manifest.operations?.map((op) => op.name));
	return operations.has("readDocument") && operations.has("replaceDocument")
		? "document"
		: operations.has("readSheet") && operations.has("replaceSheet")
			? "sheet"
			: operations.has("readPresentation") &&
				  operations.has("replacePresentation")
				? "presentation"
				: null;
}

/**
 * The blueprint version an editor manifest records in its settings;
 * revisions installed before the field existed read as version 1.
 */
export function editorManifestVersion(settings: unknown): number {
	const version = editorSettings(settings)?.blueprintVersion;
	return typeof version === "number" ? version : 1;
}

export function editorManifestSlot(settings: unknown): string | undefined {
	const slot = editorSettings(settings)?.slot;
	return typeof slot === "string" && slot ? slot : undefined;
}

function editorSettings(
	settings: unknown,
): Record<string, unknown> | undefined {
	return settings && typeof settings === "object" && !Array.isArray(settings)
		? (settings as Record<string, unknown>)
		: undefined;
}
