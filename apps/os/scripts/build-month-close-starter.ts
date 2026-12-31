import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/month-close/manifest.json";

if (import.meta.main) {
	const source = new URL("../src/runtime-apps/month-close/", import.meta.url);
	const files = await Promise.all(
		["client.js", "server.js", "README.md"].map(async (name) => [
			name,
			await Bun.file(new URL(name, source)).text(),
		]),
	);
	console.log(
		JSON.stringify(
			OsBlueprintDefinitionSchema.parse({
				gadgets: [
					{
						name: manifest.config.settings.copy.title,
						manifest,
						files: Object.fromEntries(files),
					},
				],
				requirements: {
					version: 1,
					skills: [],
					connections: [],
					policies: [],
					runtime: null,
					layout: null,
					outputs: [],
					resources: [],
				},
			}),
		),
	);
}
