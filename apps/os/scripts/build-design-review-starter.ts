import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/design-review/manifest.json";

export async function buildDesignReviewStarter() {
	const source = new URL("../src/runtime-apps/design-review/", import.meta.url);
	const files = await Promise.all(
		["client.js", "server.js", "README.md", "preview.json"].map(
			async (name) => [name, await Bun.file(new URL(name, source)).text()],
		),
	);
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: manifest.config.settings.copy.title,
				manifest,
				files: Object.fromEntries(files),
			},
		],
	});
}

if (import.meta.main)
	console.log(JSON.stringify(await buildDesignReviewStarter()));
