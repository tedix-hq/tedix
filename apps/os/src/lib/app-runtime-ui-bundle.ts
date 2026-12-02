import {
	APP_RUNTIME_CLIENT_MODULE,
	APP_RUNTIME_SERVER_MODULE,
	type AppRuntimeFiles,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { transpileAppModule } from "@tedix/api-contract/utils/app-ts-transpile";
import { BUILTIN_GADGET_MODULES } from "./app-runtime-sdk";

const FILE_MODULE_PREFIX = "tedix-file:";

/** Encode an ES module string as a base64 `data:` URL with `//# sourceURL=` for stack traces. */
export function encodeGadgetModuleDataUrl(path: string, code: string): string {
	const bytes = new TextEncoder().encode(`${code}\n//# sourceURL=${path}`);
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return `data:text/javascript;base64,${btoa(binary)}`;
}

// Matches static `import ... from "./x"` / `import "./x"` / `export ... from "./x"`
// on single or multi-line declarations without altering line counts.
const STATIC_FROM_SPECIFIER =
	/(\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?)(["'])(\.\/[^"'\r\n]+)\2/g;

function normalizeRelativeFile(spec: string): string | null {
	if (!spec.startsWith("./")) return null;
	const name = spec.slice(2);
	if (
		!name ||
		name.includes("/") ||
		name.includes("..") ||
		name === APP_RUNTIME_SERVER_MODULE ||
		name === "server.ts" ||
		name === "README.md"
	)
		return null;
	return name;
}

export interface PreparedGadgetUiBundle {
	/** `client.js` body with relative imports rewritten to import-map keys; line count is preserved. */
	entryCode: string;
	/** Safe `<script type="importmap">` JSON payload, or null when nothing needs an import map. */
	importMapJson: string | null;
}

function resolveCandidateModule(
	files: Record<string, string>,
	requested: string,
	transformModule?: (path: string, source: string) => string,
): { key: string; code: string } | null {
	const candidates = [requested];
	if (requested.endsWith(".js")) {
		const stem = requested.slice(0, -3);
		candidates.push(`${stem}.tsx`, `${stem}.ts`);
	} else if (!/\.[a-z0-9]+$/i.test(requested)) {
		candidates.push(`${requested}.tsx`, `${requested}.ts`, `${requested}.js`);
	}
	for (const candidate of candidates) {
		if (!Object.hasOwn(files, candidate)) continue;
		const raw = files[candidate]!;
		if (candidate.endsWith(".json")) {
			let parsed: unknown = raw;
			try {
				parsed = JSON.parse(raw);
			} catch {
				// Keep raw string if malformed JSON; validation catches invalid files on save.
			}
			return {
				key: `${FILE_MODULE_PREFIX}${requested}`,
				code: `export default ${JSON.stringify(parsed)};`,
			};
		}
		if (candidate.endsWith(".txt")) {
			return {
				key: `${FILE_MODULE_PREFIX}${requested}`,
				code: `export default ${JSON.stringify(raw)};`,
			};
		}
		const compiled = transformModule ? transformModule(candidate, raw) : raw;
		return {
			key: `${FILE_MODULE_PREFIX}${requested}`,
			code: compiled,
		};
	}
	return null;
}

/**
 * Prepares the browser module bundle for a runtime gadget:
 * - Resolves bare platform modules (`tedix:ui`, `tedix:charts`, `tedix:icons`, plus optional extra SDK modules)
 * - Walks relative `./<file>` static imports across the gadget's own files (excluding `server.js`)
 * - Preserves line numbers in the entry module so error line reporting remains exact.
 */
export function prepareGadgetUiBundle(
	files: AppRuntimeFiles | Record<string, string>,
	options: {
		entryPath?: string;
		extraBuiltinModules?: Readonly<Record<string, string>>;
		transformModule?: (path: string, source: string) => string;
	} = {},
): PreparedGadgetUiBundle {
	const entryPath =
		options.entryPath ??
		(Object.hasOwn(files, "client.tsx") && !files[APP_RUNTIME_CLIENT_MODULE]
			? "client.tsx"
			: Object.hasOwn(files, "client.ts") && !files[APP_RUNTIME_CLIENT_MODULE]
				? "client.ts"
				: APP_RUNTIME_CLIENT_MODULE);
	const transform = options.transformModule ?? transpileAppModule;
	const rawEntry = files[entryPath] ?? "";
	const transformedEntry = transform(entryPath, rawEntry);

	const builtins: Record<string, string> = {
		...BUILTIN_GADGET_MODULES,
		...(options.extraBuiltinModules ?? {}),
	};

	const usesImportKeyword = /\b(?:import|export)\b/.test(transformedEntry);
	if (!usesImportKeyword) {
		return { entryCode: transformedEntry, importMapJson: null };
	}

	const imports: Record<string, string> = {};
	const visited = new Set<string>();
	const queue: Array<{ path: string; code: string; isEntry?: boolean }> = [
		{ path: entryPath, code: transformedEntry, isEntry: true },
	];
	let rewrittenEntry = transformedEntry;

	// Check which built-in bare specifiers appear in any reachable file so we only
	// include the SDK modules the gadget actually uses (plus transitive `tedix:ui` for `tedix:charts`).
	const neededBuiltins = new Set<string>();
	const collectBuiltins = (code: string) => {
		for (const spec of Object.keys(builtins)) {
			if (code.includes(spec)) neededBuiltins.add(spec);
		}
	};

	while (queue.length > 0) {
		const current = queue.shift()!;
		collectBuiltins(current.code);
		const rewritten = current.code.replace(
			STATIC_FROM_SPECIFIER,
			(full, prefix: string, quote: string, spec: string) => {
				const target = normalizeRelativeFile(spec);
				if (!target) return full;
				const resolved = resolveCandidateModule(files, target, transform);
				if (!resolved) return full;
				if (!visited.has(resolved.key)) {
					visited.add(resolved.key);
					queue.push({ path: target, code: resolved.code });
				}
				return `${prefix}${quote}${resolved.key}${quote}`;
			},
		);
		if (current.isEntry) {
			rewrittenEntry = rewritten;
		} else {
			imports[`${FILE_MODULE_PREFIX}${current.path}`] =
				encodeGadgetModuleDataUrl(current.path, rewritten);
		}
	}

	if (neededBuiltins.has("tedix:charts")) neededBuiltins.add("tedix:ui");
	if (neededBuiltins.has("@tedix/gadget-ui")) {
		if (builtins["react"]) neededBuiltins.add("react");
		if (builtins["react/jsx-runtime"]) neededBuiltins.add("react/jsx-runtime");
		neededBuiltins.add("tedix:ui");
		neededBuiltins.add("tedix:icons");
	}
	if (neededBuiltins.has("react/jsx-runtime") && builtins["react"]) {
		neededBuiltins.add("react");
	}
	if (neededBuiltins.has("react-dom/client") && builtins["react"]) {
		neededBuiltins.add("react");
	}

	for (const spec of neededBuiltins) {
		const modSource = builtins[spec];
		if (modSource) {
			imports[spec] = encodeGadgetModuleDataUrl(spec, modSource);
		}
	}

	if (Object.keys(imports).length === 0) {
		return { entryCode: rewrittenEntry, importMapJson: null };
	}

	const importMapJson = JSON.stringify({ imports }).replaceAll("<", "\\u003c");
	return { entryCode: rewrittenEntry, importMapJson };
}
