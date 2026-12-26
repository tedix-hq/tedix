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

/**
 * Rewrite module names that `leads` accepts by the code between the previous
 * quote and the name. Splitting at quotes reads the source once, however
 * often it says "import".
 */
function rewriteModuleNames(
	code: string,
	leads: (before: string) => boolean,
	rewrite: (name: string) => string | undefined,
): string {
	const parts = code.split(/(["'`])/);
	for (let open = 1; open + 2 < parts.length; open += 2) {
		if (parts[open] === "`" || parts[open + 2] !== parts[open]) continue;
		const name = rewrite(parts[open + 1]!);
		if (name !== undefined && leads(parts[open - 1]!)) parts[open + 1] = name;
	}
	return parts.join("");
}

/** Rewrite `./helper.ts` imports in compiled server code to `./helper.js`. */
export function rewriteServerTsImports(code: string): string {
	return rewriteModuleNames(
		code,
		(before) => {
			const clause = before.trimEnd();
			if (clause === before) return false;
			return (
				/\b(?:import|export)$/.test(clause) ||
				(/\sfrom$/.test(clause) &&
					/\b(?:import|export)\s/.test(clause.slice(0, -4)))
			);
		},
		(name) =>
			/^\.\/[a-z0-9][a-z0-9._-]*\.ts$/.test(name)
				? `${name.slice(0, -3)}.js`
				: undefined,
	);
}

/** Point `tedix:delta` imports in server code at the module the host adds beside it. */
export function rewriteDeltaImports(code: string, module: string): string {
	return rewriteModuleNames(
		code,
		(before) => {
			const clause = before.slice(before.lastIndexOf(";") + 1).trimEnd();
			return (
				/\b(?:import|export)$/.test(clause) ||
				(/\bfrom$/.test(clause) &&
					/\b(?:import|export)\b/.test(clause.slice(0, -4)))
			);
		},
		(name) => (name === "tedix:delta" ? `./${module}` : undefined),
	);
}
