import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/sign-off/manifest.json";

export async function buildSignOffStarter() {
	const source = new URL("../src/runtime-apps/sign-off/", import.meta.url);
	const { copy, documentSlot } = manifest.config.settings;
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
				{
					slot: documentSlot,
					title: copy.documentTitle,
					gadget: copy.title,
					kind: "document",
				},
			],
		},
	});
}

if (import.meta.main) console.log(JSON.stringify(await buildSignOffStarter()));
