import { readFileSync } from "node:fs";
import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/reply-collection/manifest.json";

export function replyCollectionStarter() {
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: manifest.config.settings.copy.title,
				manifest,
				files: Object.fromEntries(
					["client.js", "server.js", "README.md"].map((name) => [
						name,
						readFileSync(
							new URL(
								`../src/runtime-apps/reply-collection/${name}`,
								import.meta.url,
							),
							"utf8",
						),
					]),
				),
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
			resources: [
				{
					slot: manifest.config.settings.replySlot,
					label: "Collection replies",
					providerId: "tedix",
					resourceType: "output",
					tokenScope: "tenant",
					scopes: [],
				},
			],
		},
	});
}

if (import.meta.main) console.log(JSON.stringify(replyCollectionStarter()));
