import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/receipt-reconciliation/manifest.json";

const source = new URL(
	"../src/runtime-apps/receipt-reconciliation/",
	import.meta.url,
);

export async function buildReceiptReconciliationStarter() {
	const build = await Bun.build({
		entrypoints: [new URL("reconcile.ts", source).pathname],
		target: "browser",
		format: "esm",
	});
	const [module] = build.outputs;
	if (!build.success || !module || build.outputs.length !== 1)
		throw new AggregateError(
			build.logs,
			"Could not build receipt reconciliation",
		);
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: manifest.config.settings.copy.title,
				manifest,
				files: {
					"client.js": await Bun.file(new URL("client.js", source)).text(),
					"reconcile.js": await module.text(),
					"server.js": await Bun.file(new URL("server.js", source)).text(),
					"README.md": await Bun.file(new URL("README.md", source)).text(),
					"preview.json": await Bun.file(
						new URL("preview.json", source),
					).text(),
				},
			},
		],
	});
}

if (import.meta.main)
	console.log(JSON.stringify(await buildReceiptReconciliationStarter()));
