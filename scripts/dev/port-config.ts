import { readFileSync } from "node:fs";
import { parse, type ParseError } from "jsonc-parser";

export type DevPortKind = "service" | "inspector" | "adapter";

export type DevPortReservation = {
	/** Directory name under apps/, which is how cleanup and docs name it. */
	app: string;
	port: number;
	kind: DevPortKind;
	/** Repo-relative file the value was read from, for conflict messages. */
	source: string;
};

type PackageScripts = Record<string, string>;

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

export function readScripts(packagePath: string): PackageScripts | undefined {
	const parsed = readJson(packagePath);
	if (!parsed || typeof parsed !== "object") return undefined;
	const scripts = (parsed as { scripts?: unknown }).scripts;
	if (!scripts || typeof scripts !== "object") return undefined;
	const output: PackageScripts = {};
	for (const [key, value] of Object.entries(scripts)) {
		if (typeof value === "string") output[key] = value;
	}
	return output;
}

/**
 * Flatten `bun run <other-script>` indirection so the port survives it.
 * `apps/os` hides its real command two hops down: `dev` -> `dev:fixtures` ->
 * `vp dev --port 3010`.
 */
export function expandScript(
	scripts: PackageScripts,
	name: string,
	seen = new Set<string>(),
): string {
	const body = scripts[name];
	if (body === undefined || seen.has(name)) return "";
	seen.add(name);
	return body.replace(
		/\bbun\s+(?:--bun\s+)?run\s+([\w:.-]+)/g,
		(match, referenced: string) => {
			const expanded = expandScript(scripts, referenced, seen);
			return expanded === "" ? match : ` ${expanded} `;
		},
	);
}

/** `--port 3010` and `--port=3010` are both in use across these scripts. */
export function explicitPortFlag(command: string): number | undefined {
	const match = command.match(/--port[\s=]+(\d+)/);
	return match?.[1] === undefined ? undefined : Number(match[1]);
}

export function parseJsonc(path: string): unknown {
	const errors: ParseError[] = [];
	// Several wrangler.jsonc files carry comments AND trailing commas, so a
	// plain JSON.parse throws on them.
	const parsed = parse(readFileSync(path, "utf8"), errors, {
		allowTrailingComma: true,
	}) as unknown;
	return errors.length > 0 ? undefined : parsed;
}
