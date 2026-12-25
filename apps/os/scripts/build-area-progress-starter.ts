import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/work-progress/manifest.json";

const sourceDir = `${import.meta.dir}/../src/runtime-apps/work-progress`;

export const AREA_PROGRESS_STARTER = {
	name: "Area progress",
	description: manifest.description,
};

export async function buildAreaProgressStarter() {
	const build = await Bun.build({
		entrypoints: [`${sourceDir}/client.tsx`],
		target: "browser",
		format: "esm",
		minify: true,
		define: {
			"process.env.NODE_ENV": '"production"',
			"import.meta.env.DEV": "false",
		},
	});
	if (!build.success)
		throw new AggregateError(build.logs, "Client build failed");
	const [client] = build.outputs;
	if (!client || build.outputs.length !== 1)
		throw new Error("Area progress needs one bundled client");

	const slot = "area";
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: AREA_PROGRESS_STARTER.name,
				manifest: {
					...manifest,
					config: {
						...manifest.config,
						settings: {
							...manifest.config.settings,
							slot,
							areaSummary: true,
							labels: {
								...manifest.config.settings.labels,
								title: "Area progress",
							},
						},
					},
					resourceGrants: [{ slot, operations: ["work.read"] }],
				},
				files: {
					"client.js": await client.text(),
					"server.js": await Bun.file(`${sourceDir}/server.js`).text(),
					"README.md": await Bun.file(`${sourceDir}/README.md`).text(),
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
					slot,
					label: "Work area",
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
	console.log(JSON.stringify(await buildAreaProgressStarter()));
