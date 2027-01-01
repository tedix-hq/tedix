import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/handbook-publication/manifest.json";

export async function buildHandbookPublicationStarter() {
	const source = new URL(
		"../src/runtime-apps/handbook-publication/",
		import.meta.url,
	);
	const { copy, draftSlot, publishedSlot } = manifest.config.settings;
	const files = await Promise.all(
		["client.js", "server.js", "README.md"].map(async (name) => [
			name,
			await Bun.file(new URL(name, source)).text(),
		]),
	);
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [{ name: copy.title, manifest, files: Object.fromEntries(files) }],
		requirements: {
			version: 1,
			outputs: [
				{ slot: draftSlot, title: copy.draftTitle },
				{ slot: publishedSlot, title: copy.publishedTitle },
			].map((output) => ({ ...output, gadget: copy.title, kind: "document" })),
		},
	});
}

if (import.meta.main)
	console.log(JSON.stringify(await buildHandbookPublicationStarter()));
