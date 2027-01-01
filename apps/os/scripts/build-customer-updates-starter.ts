import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/customer-updates/manifest.json";

export async function buildCustomerUpdatesStarter() {
	const source = `${import.meta.dir}/../src/runtime-apps/customer-updates`;
	const { copy, outputSlot, projectSlot } = manifest.config.settings;
	const files = await Promise.all(
		["client.js", "server.js", "README.md"].map(async (name) => [
			name,
			await Bun.file(`${source}/${name}`).text(),
		]),
	);
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [{ name: copy.title, manifest, files: Object.fromEntries(files) }],
		requirements: {
			version: 1,
			outputs: [
				{
					gadget: copy.title,
					kind: "document",
					title: copy.title,
					slot: outputSlot,
				},
			],
			resources: [
				{
					slot: projectSlot,
					label: "Milestone project",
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
	console.log(JSON.stringify(await buildCustomerUpdatesStarter()));
