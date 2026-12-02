import { expect, test } from "bun:test";
import {
	analyzeKumoAdapterContract,
	extractThemeTokens,
	loadThemeTokens,
	REQUIRED_BRIDGE_IMPORTS,
	SCAN_ROOTS,
	scanFile,
	scanOsInteractions,
} from "./lint-kumo";

test("OS interactions flag conditional Dialog branches and the color transition utility", () => {
	const file = "sample.tsx";
	const source = [
		"const first = open && (",
		"  <Dialog open />",
		");",
		"const second = plain ? null : <Dialog open={open} />;",
		'const row = "sm:hover:transition-colors! duration-150";',
		"const option = `focus:transition-colors ${active}`;",
		"// Examples in comments: transition-colors, open && <Dialog />",
		"const good = <Dialog open={open}>{ready && <DialogContent />}</Dialog>;",
		'const feedback = "hover:bg-kumo-tint transition-[background-color]";',
	].join("\n");
	expect(scanOsInteractions(file, source)).toEqual([
		expect.stringContaining("sample.tsx:2: Keep Dialog mounted"),
		expect.stringContaining("sample.tsx:4: Keep Dialog mounted"),
		expect.stringContaining("sample.tsx:5: Remove transition-colors"),
		expect.stringContaining("sample.tsx:6: Remove transition-colors"),
	]);
});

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

test("unknown kumo-* and tedix-* color tokens are rejected while real theme tokens pass", () => {
	const tokens = loadThemeTokens();

	expect(SCAN_ROOTS.map((root) => root.key)).toEqual(["os", "cms-runtime"]);

	const validSource = `
		const ok = [
			"has-[button:focus-visible]:ring-kumo-focus",
			"ring-2 ring-kumo-brand",
			"text-kumo-subtle text-kumo-base text-tedix-control",
			"ring-offset-kumo-base border-l-kumo-success hover:border-kumo-brand/40",
			"!bg-kumo-fill focus-visible:ring-kumo-focus!",
			"file:leading-[var(--text-tedix-control--line-height)]",
			\`bg-kumo-badge-\${tone}\`,
		];
	`;
	expect(scanFile(validSource, tokens)).toEqual([]);

	const invalidSource = [
		'const a = "has-[button:focus-visible]:ring-kumo-ring";',
		'const b = "ring-2 ring-kumo-accent";',
		'const c = "text-kumo-secondary";',
		'const d = "bg-kumo-default";',
		'const e = "border-tedix-missing text-tedix-missing bg-tedix-control";',
		'const f = "border-l-kumo-ghost";',
	].join("\n");
	expect(scanFile(invalidSource, tokens)).toEqual([
		{ kind: "invalid-token", line: 1, text: "ring-kumo-ring" },
		{ kind: "invalid-token", line: 2, text: "ring-kumo-accent" },
		{ kind: "invalid-token", line: 3, text: "text-kumo-secondary" },
		{ kind: "invalid-token", line: 4, text: "bg-kumo-default" },
		{ kind: "invalid-token", line: 5, text: "border-tedix-missing" },
		{ kind: "invalid-token", line: 5, text: "text-tedix-missing" },
		{ kind: "invalid-token", line: 5, text: "bg-tedix-control" },
		{ kind: "invalid-token", line: 6, text: "border-l-kumo-ghost" },
	]);

	const customTokens = extractThemeTokens([
		"@theme { --color-tedix-surface: #fff; --text-color-tedix-ink: #000; }",
	]);
	expect(
		scanFile('const x = "bg-tedix-surface text-tedix-ink";', customTokens),
	).toEqual([]);
	expect(scanFile('const y = "bg-tedix-ink";', customTokens)).toEqual([
		{ kind: "invalid-token", line: 1, text: "bg-tedix-ink" },
	]);
});
