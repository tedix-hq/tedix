import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/programme-notices/manifest.json";

export async function buildProgrammeNoticesStarter() {
	const source = `${import.meta.dir}/../src/runtime-apps/programme-notices`;
	const files = await Promise.all(
		["client.js", "server.js", "README.md"].map(async (name) => [
			name,
			await Bun.file(`${source}/${name}`).text(),
		]),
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
	console.log(JSON.stringify(await buildProgrammeNoticesStarter()));
