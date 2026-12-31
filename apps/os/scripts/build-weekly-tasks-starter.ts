import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/weekly-tasks/manifest.json";

export async function buildWeeklyTasksStarter() {
	const source = `${import.meta.dir}/../src/runtime-apps/weekly-tasks`;
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: manifest.config.settings.copy.title,
				manifest,
				files: {
					"client.js": await Bun.file(`${source}/client.js`).text(),
					"server.js": await Bun.file(`${source}/server.js`).text(),
					"README.md": await Bun.file(`${source}/README.md`).text(),
				},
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
					slot: manifest.config.settings.slot,
					label: "Project",
					providerId: "tedix",
					resourceType: "project",
					tokenScope: "tenant",
					scopes: [],
				},
			],
		},
	});
}

if (import.meta.main)
	console.log(JSON.stringify(await buildWeeklyTasksStarter()));
