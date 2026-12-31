import type { OsAppStarterSlot } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { starterSlotColumns } from "@tedix/api-contract/utils/os-app-starter-columns";

export type OsAppStarterApp = OsBlueprintDefinition["gadgets"][number];

export function gallerySheetInputs(definition: OsBlueprintDefinition) {
	const columnsByApp = definition.gadgets.map(({ manifest }) =>
		starterSlotColumns(manifest),
	);
	const sampleRowsByApp = definition.gadgets.map(({ manifest }) => {
		const settings = isRecord(manifest.config)
			? manifest.config.settings
			: null;
		return isRecord(settings) && isRecord(settings.sampleRowsBySlot)
			? settings.sampleRowsBySlot
			: {};
	});
	return (definition.requirements?.resources ?? []).flatMap((requirement) => {
		if (
			requirement.providerId !== "tedix" ||
			requirement.resourceType !== "output" ||
			requirement.tokenScope === "user" ||
			requirement.scopes.length
		)
			return [];
		const columns = new Map(
			columnsByApp.flatMap((app) =>
				(app.get(requirement.slot) ?? []).map(
					(column) => [column.name, column] as const,
				),
			),
		);
		const sampleRows = sampleRowsByApp
			.map((counts) => counts[requirement.slot])
			.find(
				(value): value is number =>
					typeof value === "number" &&
					Number.isInteger(value) &&
					value > 0 &&
					value <= 50000,
			);
		return [
			{
				slot: requirement.slot,
				label: requirement.label,
				columns: [...columns.values()],
				...(sampleRows === undefined ? {} : { sampleRows }),
			},
		];
	});
}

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
		manifest.navigation?.work || settings.workConfig || settings.workView,
	);
}

/**
 * The one app of a template that can be added to an existing workspace: the
 * template installs exactly one ordinary app, and its only outside needs are
 * workspace sheets and at most one linked Work area. Anything that brings
 * skills, connections, policies, provisioning or a factory still needs a
 * whole workspace from Templates.
 */
export function singleAppStarter(
	definition: OsBlueprintDefinition,
): { app: OsAppStarterApp; resources: OsAppStarterSlot[] } | null {
	if (definition.gadgets.length !== 1) return null;
	if (
		definition.provisioning ||
		definition.factory ||
		definition.starterContent
	)
		return null;
	const requirements = definition.requirements;
	if (
		requirements &&
		(requirements.skills.length > 0 ||
			requirements.connections.length > 0 ||
			requirements.policies.length > 0)
	)
		return null;
	const app = definition.gadgets[0]!;
	if (isBuiltInAppSurface(app.manifest)) return null;
	const resources: OsAppStarterSlot[] = [];
	let projectSlot: string | undefined;
	for (const {
		providerId,
		slot,
		label,
		resourceType,
	} of requirements?.resources ?? []) {
		if (
			providerId !== "tedix" ||
			(resourceType !== "output" && resourceType !== "project")
		)
			return null;
		if (resourceType === "project") {
			if (projectSlot) return null;
			projectSlot = slot;
		}
		resources.push({ slot, label, resourceType });
	}
	if (
		app.manifest.resourceGrants?.some(
			(grant) =>
				grant.operations.includes("work.read") && grant.slot !== projectSlot,
		)
	)
		return null;
	return { app, resources };
}
