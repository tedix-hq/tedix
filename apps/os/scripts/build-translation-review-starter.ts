import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/translation-review/manifest.json";

export async function buildTranslationReviewStarter() {
	const source = new URL(
		"../src/runtime-apps/translation-review/",
		import.meta.url,
	);
	const files = await Promise.all(
		["client.js", "server.js", "passages.js", "README.md"].map(async (name) => [
			name,
			await Bun.file(new URL(name, source)).text(),
		]),
	);
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: manifest.config.settings.copy.title,
				manifest,
				files: Object.fromEntries(files),
			},
		],
		requirements: {
			version: 1,
			resources: [
				{ slot: "translation_source", label: "Original document" },
				{ slot: "translation_copy", label: "Translated copy" },
			].map((resource) => ({
				...resource,
				providerId: "tedix",
				resourceType: "output",
				scopes: [],
				tokenScope: "tenant",
			})),
		},
	});
}

if (import.meta.main)
	console.log(JSON.stringify(await buildTranslationReviewStarter()));
