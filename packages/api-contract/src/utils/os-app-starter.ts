import type {
	OsBlueprintDefinition,
	OsGadgetManifest,
} from "../schemas/os-workspaces";

export type OsAppStarterApp = OsBlueprintDefinition["gadgets"][number];

/** Entry prefixes of the built-in Doc, Sheet and Slides output editors. */
const OUTPUT_EDITOR_ENTRY_PREFIXES = [
	"tedix:app/doc",
	"tedix:app/sheet",
	"tedix:app/slides",
] as const;

function manifestSettings(manifest: OsGadgetManifest): Record<string, unknown> {
	const settings = manifest.config?.settings;
	return settings && typeof settings === "object" && !Array.isArray(settings)
		? settings
		: {};
}

/**
 * Output editors open a document, sheet or deck, and Work-board apps belong to
 * the Work views. Both come with the workspace or the output they show, so
 * neither is an app someone adds from + New. Read from the manifest, never
 * from a template name or organization.
 */
export function isBuiltInAppSurface(manifest: OsGadgetManifest): boolean {
	const settings = manifestSettings(manifest);
	if (
		OUTPUT_EDITOR_ENTRY_PREFIXES.some((prefix) =>
			manifest.entry.startsWith(prefix),
		) ||
		typeof settings.editor === "string" ||
		typeof settings.blueprintVersion === "number"
	)
		return true;
	return Boolean(
		manifest.navigation?.board ||
		manifest.navigation?.work ||
		settings.workConfig ||
		settings.workView,
	);
}

/**
 * The one app of a template that can be added to an existing workspace: the
 * template installs exactly one ordinary app, and its only outside needs are
 * workspace sheets. Anything that brings skills, connections, policies,
 * provisioning or a factory still needs a whole workspace from Templates.
 */
export function singleAppStarter(
	definition: OsBlueprintDefinition,
): OsAppStarterApp | null {
	if (definition.gadgets.length !== 1) return null;
	if (definition.provisioning || definition.factory) return null;
	const requirements = definition.requirements;
	if (
		requirements &&
		(requirements.skills.length > 0 ||
			requirements.connections.length > 0 ||
			requirements.policies.length > 0 ||
			!(requirements.resources ?? []).every(
				(resource) =>
					resource.providerId === "tedix" && resource.resourceType === "output",
			))
	)
		return null;
	const app = definition.gadgets[0]!;
	return isBuiltInAppSurface(app.manifest) ? null : app;
}
