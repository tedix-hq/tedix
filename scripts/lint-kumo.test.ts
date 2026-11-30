import { expect, test } from "bun:test";
import {
	analyzeKumoAdapterContract,
	REQUIRED_BRIDGE_IMPORTS,
} from "./lint-kumo";

test("public SSR adapters retain import boundaries and require the public token bridge", () => {
	const input = {
		os: {
			app: "os" as const,
			kumoVersion: "2.19.1",
			bridge: REQUIRED_BRIDGE_IMPORTS.join("\n"),
		},
		cmsRuntime: {
			app: "cms-runtime" as const,
			kumoVersion: "2.19.1",
			bridge:
				'@import "@cloudflare/kumo/styles/tailwind";\n@import "@tedix/design-tokens/public.css";',
		},
		imports: [
			{
				file: "apps/cms-runtime/src/components/kumo/download-link.ts",
				source:
					'import { LinkButton } from "@cloudflare/kumo/components/button";',
			},
		],
	};
	expect(analyzeKumoAdapterContract(input)).toEqual([]);
	expect(
		analyzeKumoAdapterContract({
			...input,
			imports: [
				{
					...input.imports[0]!,
					file: "apps/cms-runtime/src/marketing-release-pages.ts",
				},
			],
		}),
	).toContainEqual(expect.stringContaining("outside an authorized UI adapter"));
	expect(
		analyzeKumoAdapterContract({
			...input,
			cmsRuntime: { ...input.cmsRuntime, bridge: REQUIRED_BRIDGE_IMPORTS[0] },
		}),
	).toContainEqual(expect.stringContaining("must import"));
	expect(
		analyzeKumoAdapterContract({
			...input,
			imports: [
				{
					...input.imports[0]!,
					source: 'import { LinkButton } from "@cloudflare/kumo";',
				},
			],
		}),
	).toContainEqual(expect.stringContaining("aggregate barrel"));
});
