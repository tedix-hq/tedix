import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/call-follow-ups/manifest.json";

export async function buildCallFollowUpsStarter() {
	const source = new URL(
		"../src/runtime-apps/call-follow-ups/",
		import.meta.url,
	);
	const files = await Promise.all(
		["client.js", "server.js", "correction.ts", "README.md"].map(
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
		requirements: {
			version: 1,
			resources: [
				{ slot: "call_note", label: "Original call note" },
				{ slot: "call_summaries", label: "Saved call summaries" },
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
	console.log(JSON.stringify(await buildCallFollowUpsStarter()));
