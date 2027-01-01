import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/weekly-hours/manifest.json";

export async function buildWeeklyHoursStarter() {
	const source = `${import.meta.dir}/../src/runtime-apps/weekly-hours`;
	const bundle = await Bun.build({
		entrypoints: [`${source}/duration.ts`],
		target: "browser",
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const files = await Promise.all(
		["client.js", "server.ts", "README.md", "preview.json"].map(
			async (name) => [name, await Bun.file(`${source}/${name}`).text()],
		),
	);
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: manifest.config.settings.copy.title,
				manifest,
				files: {
					...Object.fromEntries(files),
					"duration.js": await bundle.outputs[0]!.text(),
				},
			},
		],
		requirements: { version: 1 },
	});
}

if (import.meta.main)
	console.log(JSON.stringify(await buildWeeklyHoursStarter()));
