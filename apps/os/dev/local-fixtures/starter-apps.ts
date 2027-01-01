import { readFileSync } from "node:fs";
import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import type { OsBlueprintRevision } from "@tedix/api-contract/schemas/os-blueprints";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { receiptReviewManifest } from "../../src/runtime-apps/receipt-review/receipt-review-manifest";
import absences from "../../src/runtime-apps/team-absences/manifest.json";
import { fid, ORG_ID, T0 } from "./core";

function runtimeFiles(app: string) {
	return Object.fromEntries(
		["client.js", "server.js"].map((file) => [
			file,
			readFileSync(
				new URL(`../../src/runtime-apps/${app}/${file}`, import.meta.url),
				"utf8",
			),
		]),
	);
}

const trip = receiptReviewManifest({
	people: ["Alex", "Sam", "Jo"],
	currency: "EUR",
	minorDigits: 2,
});
const definitions: OsBlueprintRevision["definition"][] = (
	[
		["team-absences", absences.config.settings.copy.title, absences],
		["receipt-review", trip.config.settings.title, trip],
	] as const
).map(([slug, name, manifest]) => ({
	gadgets: [
		{
			name,
			manifest: manifest as unknown as OsGadgetManifest,
			files: runtimeFiles(slug),
		},
	],
	requirements: null,
}));

export const starterBlueprints: OsBlueprintWithVisibility[] = definitions.map(
	(definition, index) => ({
		id: fid("5a", index + 1),
		organizationId: index === 0 ? ORG_ID : fid("5a", 3),
		name: definition.gadgets[0]!.name,
		description: null,
		status: "published",
		visibility: index === 0 ? "org" : "catalog",
		currentRevisionId: fid("5b", index + 1),
		lineage: null,
		createdByKind: "user",
		createdById: "dev-operator",
		createdAt: T0,
		updatedAt: T0,
	}),
);

export const starterRevisions: OsBlueprintRevision[] = starterBlueprints.map(
	(blueprint, index) => ({
		id: blueprint.currentRevisionId!,
		organizationId: blueprint.organizationId,
		blueprintId: blueprint.id,
		revision: 1,
		definition: definitions[index]!,
		createdByKind: "user",
		createdById: "dev-operator",
		createdAt: T0,
		publishedAt: T0,
	}),
);
