import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { OsBlueprintWithVisibility } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import type { OsBlueprintRevision } from "@tedix/api-contract/schemas/os-blueprints";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { receiptReviewManifest } from "../../src/runtime-apps/receipt-review/receipt-review-manifest";
import absences from "../../src/runtime-apps/team-absences/manifest.json";
import { fid, ORG_ID, T0 } from "./core";
import { state } from "./state";

function runtimeFiles(app: string) {
	const directory = resolve(
		dirname(fileURLToPath(import.meta.url)),
		"../../src/runtime-apps",
		app,
	);
	return Object.fromEntries(
		["client.js", "server.js"].map((file) => [
			file,
			readFileSync(resolve(directory, file), "utf8"),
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
type StarterDefinition = {
	definition: OsBlueprintDefinition;
	reads: Record<string, unknown> | null;
};

let starters: StarterDefinition[] = [];

export function configureLocalStarterApps(definitions: StarterDefinition[]) {
	starters = definitions;
}

export function installLocalStarterApps() {
	for (const [index, { definition, reads }] of starters.entries()) {
		const { name, manifest } = definition.gadgets[0]!;
		// Keep the existing organization/catalog entries and their search links.
		const existing = starterBlueprints.find(
			(blueprint) => blueprint.name === name,
		);
		if (existing) {
			const blueprintIndex = state.blueprints.findIndex(
				({ id }) => id === existing.id,
			);
			const revisionIndex = state.blueprintRevisions.findIndex(
				({ id }) => id === existing.currentRevisionId,
			);
			state.blueprints[blueprintIndex] = {
				...existing,
				description: manifest.description ?? null,
			};
			state.blueprintRevisions[revisionIndex] = {
				...state.blueprintRevisions[revisionIndex]!,
				definition,
			};
			if (reads) state.starterReads[existing.id] = reads;
			continue;
		}
		const id = fid("ea", index + 1);
		const revisionId = fid("eb", index + 1);
		const creator = {
			createdByKind: "user" as const,
			createdById: "dev-operator",
		};
		state.blueprints.push({
			id,
			name,
			organizationId: ORG_ID,
			description: manifest.description ?? null,
			status: "published",
			visibility: "org",
			currentRevisionId: revisionId,
			lineage: null,
			...creator,
			createdAt: T0,
			updatedAt: T0,
		});
		state.blueprintRevisions.push({
			id: revisionId,
			organizationId: ORG_ID,
			blueprintId: id,
			revision: 1,
			definition,
			...creator,
			createdAt: T0,
			publishedAt: T0,
		});
		if (reads) state.starterReads[id] = reads;
	}
}
