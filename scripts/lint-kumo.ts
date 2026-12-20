#!/usr/bin/env bun

/**
 * The Tedix Kumo design contract (`bun run lint:kumo`).
 * There is no debt baseline: any finding exits 1.
 *
 * 1. COLORS — OS and CMS runtime source uses real Kumo semantic tokens or
 *    `--tedix-hue-*` categorical tokens, never a raw Tailwind palette step
 *    (`bg-emerald-500`) or an unknown `kumo-*`/`tedix-*` colour token.
 * 2. ADAPTERS — OS and public release pages declare `@cloudflare/kumo` and
 *    import it only in their app-local adapters or theme bridge, never the
 *    aggregate barrel. Each bridge loads Kumo styles and its Tedix tokens.
 * 3. TOKENS — see below.
 * 4. INTERACTIONS — OS dialogs manage visibility through `open`, and
 *    hover color changes are immediate. Ordinary OS controls use the adapters.
 */
/**
 * TOKENS: fail when the Tedix Kumo bridge (`packages/design-tokens/src/kumo.css`)
 * and Kumo's own theme-generator token set disagree. The projection is matched by
 * name only, so a token Kumo renames would silently fall back to Kumo's default.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSync } from "oxc-parser";
import { type AstNode, lineAt, parseModule, walk } from "./oxc-ast.ts";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

// ── 1. Colors ───────────────────────────────────────────────────────────────

export type ScanRoot = {
	readonly key: string;
	readonly dir: string;
	readonly extensions: readonly string[];
	readonly excludes: readonly RegExp[];
};

const COMMON_EXCLUDES = [
	/\/node_modules\//,
	/\/dist\//,
	/\.d\.ts$/,
	/\.stories\.[jt]sx?$/,
	/\.test\.(?:browser\.)?[jt]sx?$/,
] as const;

export const SCAN_ROOTS: readonly ScanRoot[] = [
	{
		key: "os",
		dir: join(REPO_ROOT, "apps/os/src"),
		extensions: [".ts", ".tsx"],
		excludes: COMMON_EXCLUDES,
	},
	{
		key: "cms-runtime",
		dir: join(REPO_ROOT, "apps/cms-runtime/src"),
		extensions: [".ts", ".tsx"],
		excludes: COMMON_EXCLUDES,
	},
];

/*
 * The Tailwind v4 palette family names. `black`, `white`, and `transparent` are
 * deliberately absent — they carry no palette step and `bg-white`, `text-black`,
 * and `ring-transparent` stay legal under Kumo's rule 1.
 */
export const TAILWIND_COLOR_FAMILIES = new Set([
	"amber",
	"blue",
	"cyan",
	"emerald",
	"fuchsia",
	"gray",
	"green",
	"indigo",
	"lime",
	"neutral",
	"orange",
	"pink",
	"purple",
	"red",
	"rose",
	"sky",
	"slate",
	"stone",
	"teal",
	"violet",
	"yellow",
	"zinc",
]);

const COLOR_UTILITY_PREFIXES = [
	"accent",
	"bg",
	"border-t",
	"border-b",
	"border-l",
	"border-r",
	"border-x",
	"border-y",
	"border-s",
	"border-e",
	"border",
	"caret",
	"decoration",
	"divide",
	"fill",
	"from",
	"outline",
	"placeholder",
	"ring-offset",
	"ring",
	"stroke",
	"text",
	"to",
	"via",
];

const COLOR_UTILITY_RE = new RegExp(
	`(?:^|[^a-zA-Z0-9-])((?:[a-z-]+:)*)(${COLOR_UTILITY_PREFIXES.join(
		"|",
	)})-([a-z][a-z0-9]*)(?:-(\\d{2,3}))?(?:/\\d{1,3})?(?![a-zA-Z0-9-])`,
	"g",
);

const SEMANTIC_TOKEN_UTILITY_RE = new RegExp(
	`(?:^|[^a-zA-Z0-9_-])(${COLOR_UTILITY_PREFIXES.join(
		"|",
	)})-((?:kumo|tedix)-[a-z0-9]+(?:-[a-z0-9]+)*)(?:/(?:\\d{1,3}|\\[[^\\]]+\\]))?(?![a-zA-Z0-9_-])`,
	"g",
);

export type ThemeColorTokens = {
	/** Token names from `--color-<name>` in `@theme` (valid on every color utility prefix). */
	readonly color: ReadonlySet<string>;
	/** Token names from `--text-color-<name>` in `@theme` (valid on `text-*` only). */
	readonly textColor: ReadonlySet<string>;
	/** Token names from `--text-<name>` in `@theme` (font-size utilities valid on `text-*` only). */
	readonly textSize: ReadonlySet<string>;
};

export type Finding =
	| { kind: "palette"; line: number; text: string }
	| { kind: "invalid-token"; line: number; text: string };

function extractThemeBlocks(css: string): string[] {
	const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const blocks: string[] = [];
	const headerRe = /@theme(?:\s+inline)?\s*\{/g;
	for (let m = headerRe.exec(stripped); m; m = headerRe.exec(stripped)) {
		let depth = 1;
		let i = m.index + m[0].length;
		const start = i;
		while (i < stripped.length && depth > 0) {
			if (stripped[i] === "{") depth++;
			else if (stripped[i] === "}") depth--;
			i++;
		}
		blocks.push(stripped.slice(start, i - 1));
		headerRe.lastIndex = i;
	}
	return blocks;
}

export function extractThemeTokens(
	cssSources: readonly string[],
): ThemeColorTokens {
	const color = new Set<string>();
	const textColor = new Set<string>();
	const textSize = new Set<string>();

	for (const css of cssSources) {
		for (const block of extractThemeBlocks(css)) {
			for (const m of block.matchAll(
				/(?:^|[\s;])--(color|text-color|text)-((?:kumo|tedix)-[a-z0-9-]+)\s*:/g,
			)) {
				const [, namespace, token] = m;
				if (!token || token.includes("--")) continue;
				if (namespace === "color") color.add(token);
				else if (namespace === "text-color") textColor.add(token);
				else if (namespace === "text") textSize.add(token);
			}
		}
	}

	return { color, textColor, textSize };
}

function isValidSemanticToken(
	prefix: string,
	token: string,
	validTokens: ThemeColorTokens,
): boolean {
	if (validTokens.color.has(token)) return true;
	if (prefix === "text") {
		return validTokens.textColor.has(token) || validTokens.textSize.has(token);
	}
	return false;
}

function listSourceFiles(dir: string, root: ScanRoot): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const child = join(dir, entry.name);
		if (root.excludes.some((pattern) => pattern.test(`${child}/`))) return [];
		if (entry.isDirectory()) return listSourceFiles(child, root);
		if (!root.extensions.some((ext) => entry.name.endsWith(ext))) return [];
		return root.excludes.some((pattern) => pattern.test(child)) ? [] : [child];
	});
}

function lineNumberAt(source: string, index: number): number {
	return source.slice(0, index).split("\n").length;
}

export function scanFile(
	source: string,
	validTokens?: ThemeColorTokens,
): Finding[] {
	const findings: Finding[] = [];

	COLOR_UTILITY_RE.lastIndex = 0;
	for (
		let m = COLOR_UTILITY_RE.exec(source);
		m;
		m = COLOR_UTILITY_RE.exec(source)
	) {
		const [, variants = "", prefix, family, step] = m;
		if (!family || !TAILWIND_COLOR_FAMILIES.has(family)) continue;
		// A palette family with no numeric step is a Tailwind v4 named color only
		// when the family is a real palette name; `bg-red` alone is not emitted by
		// Tailwind, so require the step to avoid matching `text-green` in prose.
		if (!step) continue;
		findings.push({
			kind: "palette",
			line: lineNumberAt(source, m.index),
			text: `${variants}${prefix}-${family}-${step}`,
		});
	}

	if (validTokens) {
		SEMANTIC_TOKEN_UTILITY_RE.lastIndex = 0;
		for (
			let m = SEMANTIC_TOKEN_UTILITY_RE.exec(source);
			m;
			m = SEMANTIC_TOKEN_UTILITY_RE.exec(source)
		) {
			const [, prefix, token] = m;
			if (!prefix || !token) continue;
			if (isValidSemanticToken(prefix, token, validTokens)) continue;
			findings.push({
				kind: "invalid-token",
				line: lineNumberAt(source, m.index),
				text: `${prefix}-${token}`,
			});
		}
	}

	return findings;
}

// ── 2. Adapters ─────────────────────────────────────────────────────────────

export type KumoAppSnapshot = {
	readonly app: "os" | "cms-runtime";
	readonly bridge: string;
	readonly kumoVersion: string | undefined;
};

export type KumoImportSite = {
	readonly file: string;
	readonly source: string;
};

export type KumoAdapterContractInput = {
	readonly imports: readonly KumoImportSite[];
	readonly os: KumoAppSnapshot;
	readonly cmsRuntime: KumoAppSnapshot;
};

export const REQUIRED_BRIDGE_IMPORTS = [
	'@import "@cloudflare/kumo/styles/tailwind";',
	'@import "@tedix/design-tokens/kumo.css";',
] as const;

function isAuthorizedKumoImport(file: string): boolean {
	return (
		file.startsWith("apps/os/src/components/kumo/") ||
		file === "apps/os/src/kumo-tedix.css" ||
		file.startsWith("apps/cms-runtime/src/components/kumo/") ||
		file === "apps/cms-runtime/src/kumo-public.css"
	);
}

export function analyzeKumoAdapterContract(
	input: KumoAdapterContractInput,
): string[] {
	const findings: string[] = [];

	if (!input.os.kumoVersion) {
		findings.push("OS must declare @cloudflare/kumo.");
	}

	for (const requiredImport of REQUIRED_BRIDGE_IMPORTS) {
		if (!input.os.bridge.includes(requiredImport)) {
			findings.push(`os Kumo bridge must import ${requiredImport}`);
		}
	}
	if (!input.cmsRuntime.kumoVersion)
		findings.push("cms-runtime must declare @cloudflare/kumo.");
	for (const requiredImport of [
		REQUIRED_BRIDGE_IMPORTS[0],
		'@import "@tedix/design-tokens/public.css";',
	]) {
		if (!input.cmsRuntime.bridge.includes(requiredImport))
			findings.push(`cms-runtime Kumo bridge must import ${requiredImport}`);
	}

	for (const site of input.imports) {
		if (!isAuthorizedKumoImport(site.file)) {
			findings.push(
				`${site.file} imports @cloudflare/kumo outside an authorized UI adapter or theme bridge.`,
			);
		}
		if (/from\s+["']@cloudflare\/kumo["']/.test(site.source)) {
			findings.push(
				`${site.file} imports Kumo's aggregate barrel; use a granular component or primitive module.`,
			);
		}
	}

	return findings;
}

/** The shape of an oxc top-level statement this gate reads. */
type ModuleStatement = {
	type: string;
	start: number;
	end: number;
	source?: { value: string };
};

const SKIP_DIRECTORIES = new Set([
	".git",
	".output",
	".tanstack",
	".wrangler",
	"dist",
	"node_modules",
]);
const SOURCE_EXTENSIONS = new Set([".css", ".ts", ".tsx"]);

function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function collectFiles(
	directory: string,
	root = directory,
): Record<string, string> {
	const files: Record<string, string> = {};
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!SKIP_DIRECTORIES.has(entry.name)) {
				Object.assign(files, collectFiles(join(directory, entry.name), root));
			}
			continue;
		}
		if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name)))
			continue;
		const absolute = join(directory, entry.name);
		files[relative(root, absolute)] = readFileSync(absolute, "utf8");
	}
	return files;
}

/**
 * Top-level statements of one module, as oxc's ESTree nodes.
 *
 * `start`/`end` are offsets into the same string we pass in, so slicing it
 * reproduces a statement's source text exactly the way TypeScript's
 * `node.getText()` used to. A parse failure is a hard error rather than an
 * empty body: every one of the 4003 files this gate walks parses cleanly, so
 * a failure means malformed source, and silently returning no statements
 * would drop that file out of the contract without any signal.
 */
function parseModuleBody(
	path: string,
	source: string,
): ReadonlyArray<ModuleStatement> {
	const parsed = parseSync(path, source, {
		lang: path.endsWith(".tsx") ? "tsx" : "ts",
	});
	const failure = parsed.errors[0];
	if (failure) {
		throw new Error(`${path}: ${failure.message}`);
	}
	return parsed.program.body as ReadonlyArray<ModuleStatement>;
}

function snapshot(
	app: KumoAppSnapshot["app"],
	bridgePath: string,
): KumoAppSnapshot {
	const packageJson = readJson(join(REPO_ROOT, `apps/${app}/package.json`));
	const dependencies = packageJson.dependencies as
		| Record<string, string>
		| undefined;
	return {
		app,
		bridge: readFileSync(join(REPO_ROOT, bridgePath), "utf8"),
		kumoVersion: dependencies?.["@cloudflare/kumo"],
	};
}

function collectKumoImports(): KumoImportSite[] {
	const imports: KumoImportSite[] = [];
	for (const root of ["apps", "packages"] as const) {
		const files = collectFiles(join(REPO_ROOT, root));
		for (const [file, source] of Object.entries(files)) {
			const repositoryPath = `${root}/${file}`;
			if (file.endsWith(".css")) {
				const matches = source.matchAll(
					/@import\s+["'](@cloudflare\/kumo(?:\/[^"']*)?)["']/g,
				);
				for (const match of matches) {
					imports.push({ file: repositoryPath, source: match[0] });
				}
				continue;
			}
			for (const statement of parseModuleBody(repositoryPath, source)) {
				if (
					statement.type !== "ImportDeclaration" &&
					statement.type !== "ExportNamedDeclaration" &&
					statement.type !== "ExportAllDeclaration"
				) {
					continue;
				}
				// `export { x }` with no `from` clause carries no specifier.
				const specifier = statement.source?.value;
				if (specifier?.startsWith("@cloudflare/kumo")) {
					imports.push({
						file: repositoryPath,
						source: source.slice(statement.start, statement.end),
					});
				}
			}
		}
	}
	return imports;
}

export function runKumoAdapterLint(): string[] {
	return analyzeKumoAdapterContract({
		imports: collectKumoImports(),
		os: snapshot("os", "apps/os/src/kumo-tedix.css"),
		cmsRuntime: snapshot("cms-runtime", "apps/cms-runtime/src/kumo-public.css"),
	});
}

// ── 3. Tokens ───────────────────────────────────────────────────────────────

const bridgePath = join(REPO_ROOT, "packages/design-tokens/src/kumo.css");

/**
 * Tokens we deliberately do not project, with the reason. Keep this empty
 * unless a token genuinely has no Tedix meaning — an entry here is a decision
 * to inherit Cloudflare's value, so it needs to be an argued one.
 */
const UNPROJECTED_BY_DESIGN = new Map<string, string>();

/**
 * Kumo resolves from `apps/os`, which is the app that consumes the bridge.
 * Resolving from the repo root would need the package hoisted to the root
 * manifest, which it is not.
 *
 * The theme-generator subpath publishes only an `import` condition, so
 * `require.resolve` on it fails. Resolve the manifest — which does publish a
 * default condition — and walk to the built config from there.
 */
function resolveKumoPackageRoot(): string {
	const require = createRequire(
		pathToFileURL(join(REPO_ROOT, "apps/os/package.json")),
	);
	return dirname(require.resolve("@cloudflare/kumo/package.json"));
}

function loadKumoThemeConfig(): Promise<{
	THEME_CONFIG: { color: object; text: object };
}> {
	const configPath = join(
		resolveKumoPackageRoot(),
		"dist/scripts/theme-generator/config.js",
	);
	return import(pathToFileURL(configPath).href);
}

export function loadThemeTokens(): ThemeColorTokens {
	const cssPaths = [
		join(resolveKumoPackageRoot(), "dist/styles/theme-kumo.css"),
		join(REPO_ROOT, "packages/design-tokens/src/kumo.css"),
		join(REPO_ROOT, "packages/design-tokens/src/public.css"),
		join(REPO_ROOT, "apps/os/src/styles.css"),
	];
	return extractThemeTokens(
		cssPaths
			.filter((path) => existsSync(path))
			.map((path) => readFileSync(path, "utf8")),
	);
}

export function authoritativeTokens(themeConfig: {
	color: object;
	text: object;
}): Set<string> {
	const tokens = new Set<string>();
	for (const name of Object.keys(themeConfig.color)) {
		tokens.add(`--color-${name}`);
	}
	for (const name of Object.keys(themeConfig.text)) {
		tokens.add(`--text-color-${name}`);
	}
	return tokens;
}

/**
 * Declarations only — a `var()` read is a consumer, not a projection, and the
 * bridge reads its own tokens constantly while deriving the surface ladder.
 */
export function projectedTokens(css: string): Set<string> {
	const declared = new Set<string>();
	for (const match of css.matchAll(
		/^\s*(--(?:color|text-color)-kumo-[a-z0-9-]+)\s*:/gm,
	)) {
		declared.add(match[1] as string);
	}
	return declared;
}

async function tokenFindings(): Promise<string[]> {
	const { THEME_CONFIG } = await loadKumoThemeConfig();
	const authoritative = authoritativeTokens(THEME_CONFIG);
	const projected = projectedTokens(readFileSync(bridgePath, "utf8"));
	const missing = [...authoritative]
		.filter((token) => !projected.has(token))
		.filter((token) => !UNPROJECTED_BY_DESIGN.has(token))
		.sort();
	const dead = [...projected]
		.filter((token) => !authoritative.has(token))
		.sort();
	const bridge = relative(REPO_ROOT, bridgePath);
	return [
		...missing.map(
			(token) =>
				`${bridge}: ${token} is themed by Kumo but never projected — the component silently keeps Cloudflare's default on every Tedix theme.`,
		),
		...dead.map(
			(token) =>
				`${bridge}: ${token} is projected but Kumo no longer defines it — most likely renamed upstream (\`bunx @cloudflare/kumo migrate\` reports declared renames).`,
		),
	];
}

// ── 4. Interactions ─────────────────────────────────────────────────────────

const COLOR_TRANSITION_UTILITY = /(?:^|[\s:])!?transition-colors!?(?=\s|$)/;

const OS_RAW_CONTROLS = new Map([
	["button", "Button"],
	["input", "Input"],
	["select", "Select"],
	["textarea", "Textarea"],
	["table", "Table"],
]);

// These render document/markdown content, a sheet grid, or embedded widget HTML.
const OS_CONTROL_RENDERERS = new Set([
	"components/chat-markdown.tsx",
	"components/document-read-node.tsx",
	"components/sheet-read-view.tsx",
	"components/widget-frame.tsx",
	"components/widget-app-frame.tsx",
]);

export function scanOsRawControls(file: string, source: string): string[] {
	const path = file.replace(/^apps\/os\/src\//, "");
	if (
		!path.endsWith(".tsx") ||
		/^(?:components\/kumo|gadgets|runtime-apps)\//.test(path) ||
		OS_CONTROL_RENDERERS.has(path)
	) {
		return [];
	}

	const findings: string[] = [];
	walk(parseModule(file, source), (node) => {
		if (node.type !== "JSXOpeningElement") return;
		const name = node.name as AstNode;
		if (name.type !== "JSXIdentifier" || typeof name.name !== "string") return;
		const adapter = OS_RAW_CONTROLS.get(name.name);
		if (!adapter) return;
		if (
			name.name === "input" &&
			(node.attributes as AstNode[]).some((attribute) => {
				if (attribute.type !== "JSXAttribute") return false;
				const key = attribute.name as AstNode;
				const value = attribute.value as AstNode | null;
				// File inputs expose the browser's picker and use a separate trigger.
				return key.name === "type" && value?.value === "file";
			})
		) {
			return;
		}
		findings.push(
			`${file}:${lineAt(source, node.start)}: Use the local Kumo ${adapter} adapter instead of <${name.name}>.`,
		);
	});
	return findings;
}

export function scanOsInteractions(file: string, source: string): string[] {
	const findings: string[] = [];
	if (!source.includes("<Dialog") && !source.includes("transition-colors")) {
		return findings;
	}
	const report = (offset: number, message: string) => {
		findings.push(`${file}:${lineAt(source, offset)}: ${message}`);
	};
	walk(parseModule(file, source), (node) => {
		const classes =
			node.type === "Literal"
				? node.value
				: node.type === "TemplateElement"
					? (node.value as { cooked: string | null }).cooked
					: undefined;
		if (typeof classes === "string" && COLOR_TRANSITION_UTILITY.test(classes)) {
			report(
				node.start,
				"Remove transition-colors so hover feedback is immediate.",
			);
		}

		const branches =
			node.type === "ConditionalExpression"
				? [node.consequent, node.alternate]
				: node.type === "LogicalExpression"
					? [node.right]
					: [];
		for (let branch of branches as AstNode[]) {
			while (branch.type === "ParenthesizedExpression") {
				branch = branch.expression as AstNode;
			}
			if (branch.type !== "JSXElement") continue;
			const opening = branch.openingElement as AstNode;
			const name = opening.name as AstNode;
			if (name.type !== "JSXIdentifier" || name.name !== "Dialog") continue;
			report(
				branch.start,
				"Keep Dialog mounted and control visibility with its open prop.",
			);
		}
	});
	return findings;
}

// ── Runner ──────────────────────────────────────────────────────────────────

function sourceFindings(): string[] {
	const validTokens = loadThemeTokens();
	const findings: string[] = [];
	for (const root of SCAN_ROOTS) {
		if (!existsSync(root.dir)) continue;
		for (const file of listSourceFiles(root.dir, root)) {
			const path = relative(REPO_ROOT, file);
			const source = readFileSync(file, "utf8");
			if (root.key === "os") {
				findings.push(...scanOsInteractions(path, source));
				findings.push(...scanOsRawControls(path, source));
			}
			for (const finding of scanFile(source, validTokens)) {
				const message =
					finding.kind === "invalid-token"
						? `${finding.text} is not a defined Kumo or Tedix theme token and renders nothing.`
						: `${finding.text} bypasses the OS theme. Use a Kumo semantic token or --tedix-hue-* categorical token.`;
				findings.push(`${path}:${finding.line}: ${message}`);
			}
		}
	}
	return findings;
}

if (import.meta.main) {
	const findings = [
		...sourceFindings(),
		...runKumoAdapterLint(),
		...(await tokenFindings()),
	];
	if (findings.length > 0) {
		console.error("Kumo design contract failed:");
		for (const finding of findings) console.error(`  - ${finding}`);
		process.exit(1);
	}
	console.log(
		"Kumo design contract OK: semantic palette, adapter boundaries, token bridge and OS interactions.",
	);
}
