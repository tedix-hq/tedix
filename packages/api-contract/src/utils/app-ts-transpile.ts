import { transform } from "sucrase";

/**
 * Pure-JS, line-preserving TypeScript and JSX transpilation for runtime gadget
 * modules. Source `.ts` and `.tsx` files remain stored verbatim in `os_gadget_code`
 * so diffs, code review, and blueprint merges stay clean, while browsers and
 * Dynamic Worker isolates receive standard ES modules with matching line numbers.
 */
export function transpileAppModule(path: string, source: string): string {
	if (path.endsWith(".tsx")) {
		return transform(source, {
			transforms: ["typescript", "jsx"],
			jsxRuntime: "automatic",
			jsxImportSource: "react",
			production: true,
			filePath: path,
			disableESTransforms: true,
		}).code;
	}
	if (path.endsWith(".ts")) {
		return transform(source, {
			transforms: ["typescript"],
			filePath: path,
			disableESTransforms: true,
		}).code;
	}
	return source;
}

const RELATIVE_TS_IMPORT =
	/(\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?)(["'])(\.\/[a-z0-9][a-z0-9._-]*)\.ts\2/g;

/** Rewrite `./helper.ts` imports in compiled server code to `./helper.js`. */
export function rewriteServerTsImports(code: string): string {
	return code.replace(
		RELATIVE_TS_IMPORT,
		(_full, prefix: string, quote: string, stem: string) =>
			`${prefix}${quote}${stem}.js${quote}`,
	);
}

const DELTA_IMPORT =
	/(\b(?:import|export)\b(?:[^"'`;]*?\bfrom)?\s*)(["'])tedix:delta\2/g;

/** Point `tedix:delta` imports in server code at the module the host adds beside it. */
export function rewriteDeltaImports(code: string, module: string): string {
	return code.replace(
		DELTA_IMPORT,
		(_full, prefix: string, quote: string) =>
			`${prefix}${quote}./${module}${quote}`,
	);
}
