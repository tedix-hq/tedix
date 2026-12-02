import { describe, expect, it } from "vite-plus/test";
import { AppRuntimeFilesSchema } from "../schemas/os-app-runtime";
import { appRuntimeLoaderManifest } from "./app-runtime";
import {
	AppSourceValidationError,
	validateAppSource,
} from "./app-source-validation";
import { transpileAppModule } from "./app-ts-transpile";

describe("TypeScript and TSX gadget compilation", () => {
	it("accepts client.tsx and server.ts in AppRuntimeFilesSchema while preserving flat-path security", () => {
		const tsxFiles = {
			"server.ts":
				"interface Row { id: string } export class App { list(): Row[] { return []; } }",
			"client.tsx":
				'import { createRoot } from "react-dom/client"; createRoot(document.getElementById("app")!).render(<h1>Hello</h1>);',
			"metrics-card.tsx":
				"export function MetricsCard({ count }: { count: number }) { return <span>{count}</span>; }",
		};
		expect(AppRuntimeFilesSchema.safeParse(tsxFiles).success).toBe(true);
		expect(
			AppRuntimeFilesSchema.safeParse({
				...tsxFiles,
				"nested/card.tsx": "",
			}).success,
		).toBe(false);
		expect(
			AppRuntimeFilesSchema.safeParse({
				...tsxFiles,
				"__tedix_invocation.ts": "",
			}).success,
		).toBe(false);
	});

	it("transpiles server.ts for Worker Loader and excludes browser-only .tsx modules", () => {
		const manifest = appRuntimeLoaderManifest({
			"server.ts": [
				'import { formatScore } from "./score-helper.ts";',
				"export class App { read(n: number): string { return formatScore(n); } }",
			].join("\n"),
			"score-helper.ts":
				"export function formatScore(n: number): string { return `${n} pts`; }",
			"client.tsx": "export default function View() { return <div />; }",
		});
		expect(manifest.modules["server.js"]).toContain('from "./score-helper.js"');
		expect(manifest.modules["score-helper.js"]).toContain(
			"export function formatScore(n)",
		);
		expect(manifest.modules).not.toHaveProperty("client.tsx");
		expect(manifest.modules).not.toHaveProperty("client.js");
	});

	it("preserves line numbers in TSX transpilation and rejects broken TSX on validateAppSource", async () => {
		const source = [
			'import { useState } from "react";',
			"interface Props { title: string }",
			"export function Header({ title }: Props) {",
			"\tconst [n] = useState<number>(1);",
			"\treturn <h1>{title}: {n}</h1>;",
			"}",
		].join("\n");
		const compiled = transpileAppModule("client.tsx", source);
		expect(compiled.split("\n").length).toBe(source.split("\n").length);
		expect(compiled).toContain("react/jsx-runtime");

		await validateAppSource(
			async () =>
				new Response(JSON.stringify({ valid: true }), { status: 200 }),
			{
				"server.ts": "export class App {}",
				"client.tsx": source,
			},
		);

		await expect(
			validateAppSource(async () => new Response("", { status: 200 }), {
				"server.ts": "export class App {}",
				"client.tsx": "export const broken = <div><span></div>;",
			}),
		).rejects.toThrow(AppSourceValidationError);
	});
});
