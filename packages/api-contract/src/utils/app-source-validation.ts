import { parse } from "acorn";
import {
	AppRuntimeFilesSchema,
	AppRuntimeConfigSchema,
} from "../schemas/os-app-runtime";
import { transpileAppModule } from "./app-ts-transpile";
export class AppSourceValidationError extends Error {
	constructor(
		readonly code: "BAD_REQUEST" | "BAD_GATEWAY",
		message: string,
	) {
		super(message);
	}
}

function parseAppModule(code: string) {
	return parse(code, {
		ecmaVersion: "latest",
		sourceType: "module",
		locations: true,
	});
}

/** Only static module sources. A quoted example or comment must stay intact. */
export function rewriteAppModuleSources(
	code: string,
	resolve: (name: string) => string | null,
) {
	if (!code.includes("./") && !code.includes("\\")) return code;
	let program;
	try {
		program = parseAppModule(code);
	} catch {
		// An incomplete draft still needs its original browser syntax diagnostic.
		return code;
	}
	let output = "";
	let cursor = 0;
	for (const node of program.body) {
		if (
			node.type !== "ImportDeclaration" &&
			node.type !== "ExportNamedDeclaration" &&
			node.type !== "ExportAllDeclaration"
		)
			continue;
		const source = node.source;
		if (!source || typeof source.value !== "string") continue;
		const name = resolve(source.value);
		if (!name) continue;
		output += code.slice(cursor, source.start) + JSON.stringify(name);
		// Preserve diagnostic lines for specifiers with escaped line breaks.
		if (source.loc)
			output += "\n".repeat(source.loc.end.line - source.loc.start.line);
		cursor = source.end;
	}
	return output + code.slice(cursor);
}

/** Parse every JavaScript, TypeScript, and TSX file, including unlinked files. */
export function validateAppModuleSyntax(files: Record<string, string>) {
	for (const [path, source] of Object.entries(files)) {
		if (
			!path.endsWith(".js") &&
			!path.endsWith(".ts") &&
			!path.endsWith(".tsx")
		)
			continue;
		try {
			const compiled = transpileAppModule(path, source);
			parseAppModule(compiled);
		} catch (error) {
			const syntax = error as SyntaxError & {
				loc?: { line: number; column: number };
			};
			throw new AppSourceValidationError(
				"BAD_REQUEST",
				`${path}:${syntax.loc?.line ?? 1}:${(syntax.loc?.column ?? 0) + 1}: ${syntax.message}`,
			);
		}
	}
}

export async function validateAppSource(
	dryLoad: (
		files: Record<string, string>,
		compatibilityDate: string | undefined,
	) => Promise<Response>,
	files: Record<string, string>,
	compatibilityDate?: unknown,
) {
	AppRuntimeFilesSchema.parse(files);
	const config = AppRuntimeConfigSchema.parse({
		version: 1,
		compatibilityDate,
	});
	validateAppModuleSyntax(files);
	const response = await dryLoad(files, config.compatibilityDate);
	if (response.status === 400)
		throw new AppSourceValidationError(
			"BAD_REQUEST",
			(await response.text()).slice(0, 4000),
		);
	if (!response.ok)
		throw new AppSourceValidationError(
			"BAD_GATEWAY",
			"App validation unavailable; source was not saved",
		);
}
