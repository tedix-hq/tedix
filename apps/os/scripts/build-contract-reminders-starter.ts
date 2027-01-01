import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/contract-reminders/manifest.json";

const source = new URL(
	"../src/runtime-apps/contract-reminders/",
	import.meta.url,
);

export async function buildContractRemindersStarter() {
	const files = await Promise.all(
		["client.js", "server.js", "reminder.ts", "README.md", "preview.json"].map(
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
			skills: [],
			connections: [],
			policies: [],
			runtime: null,
			layout: null,
			outputs: [],
			resources: [
				{
					slot: "register",
					label: "Contract register",
					providerId: "tedix",
					resourceType: "output",
					tokenScope: "tenant",
					scopes: [],
				},
			],
		},
	});
}

if (import.meta.main)
	console.log(JSON.stringify(await buildContractRemindersStarter()));
