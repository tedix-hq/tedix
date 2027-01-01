import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/letter-drafts/manifest.json";

export async function buildLetterDraftsStarter() {
	const source = `${import.meta.dir}/../src/runtime-apps/letter-drafts`;
	const bundle = await Bun.build({
		entrypoints: [`${source}/letters.ts`],
		target: "browser",
	});
	if (!bundle.success) throw new Error(bundle.logs.join("\n"));
	const [letters, client, server, readme] = await Promise.all([
		bundle.outputs[0]!.text(),
		Bun.file(`${source}/client.js`).text(),
		Bun.file(`${source}/server.js`).text(),
		Bun.file(`${source}/README.md`).text(),
	]);
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: manifest.config.settings.copy.title,
				manifest,
				files: {
					"client.js": client,
					"letters.js": letters,
					"server.js": server,
					"README.md": readme,
				},
			},
		],
		requirements: {
			version: 1,
			resources: [
				{ slot: "letter_template", label: "Saved letter template" },
				{ slot: "letter_source", label: "Source workbook" },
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
	console.log(JSON.stringify(await buildLetterDraftsStarter()));
