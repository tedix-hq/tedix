import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/holiday-handoff/manifest.json";

const source = new URL("../src/runtime-apps/holiday-handoff/", import.meta.url);

if (import.meta.main)
	console.log(
		JSON.stringify(
			OsBlueprintDefinitionSchema.parse({
				gadgets: [
					{
						name: manifest.config.settings.copy.title,
						manifest,
						files: {
							"client.js": await Bun.file(new URL("client.js", source)).text(),
							"server.js": await Bun.file(new URL("server.js", source)).text(),
							"README.md": await Bun.file(new URL("README.md", source)).text(),
						},
					},
				],
			}),
		),
	);
