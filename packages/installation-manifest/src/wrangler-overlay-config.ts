import { parse, type ParseError } from "jsonc-parser";

type JsonPrimitive = boolean | null | number | string;
export type WranglerJsonValue =
	| JsonPrimitive
	| WranglerJsonValue[]
	| { [key: string]: WranglerJsonValue };
export type WranglerConfig = Record<string, WranglerJsonValue>;

export type WranglerOverlayMode = "deploy" | "preview";

export interface WranglerOverlayOptions {
	manifest: unknown;
	mode?: WranglerOverlayMode;
	sourceConfig: string;
	workerId: string;
}

export interface WranglerOverlayResult {
	config: WranglerConfig;
	requiredSecrets: string[];
	text: string;
}

export class WranglerOverlayError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "WranglerOverlayError";
		this.code = code;
	}
}

// Script-scoped, coordinate-free features (`ratelimits`, `version_metadata`,
// `worker_loaders`) deliberately pass through from the authored source: they
// carry no account or resource identifiers, and stripping them breaks
// fail-closed runtime paths (rate limiting 503s every request without its
// binding; skill workflows cannot load their Dynamic Worker without LOADER).
const STRIPPED_SOURCE_KEYS = new Set([
	"account_id",
	"agent_memory",
	"ai",
	"ai_search",
	"ai_search_namespaces",
	"analytics_engine_datasets",
	"artifacts",
	"assets",
	"browser",
	"containers",
	"d1_databases",
	"data_blobs",
	"dispatch_namespaces",
	"durable_objects",
	"env",
	"flagship",
	"hyperdrive",
	"images",
	"kv_namespaces",
	"logfwdr",
	"media",
	"mtls_certificates",
	"name",
	"pipelines",
	"queues",
	"r2_buckets",
	"routes",
	"secrets",
	"secrets_store_secrets",
	"send_email",
	"services",
	"stream",
	"tail_consumers",
	"text_blobs",
	"unsafe",
	"vars",
	"vectorize",
	"wasm_modules",
	"websearch",
	"workflows",
	"workers_dev",
]);
const SECRET_LIKE_KEY =
	/(?:^|_)(?:API_KEY|CREDENTIAL|PASSWORD|PRIVATE_KEY|SECRET|TOKEN)(?:_|$)/i;
const PASS_REFERENCE_PREFIX = ["pass:", "//"].join("");

export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readAuthoredRuntime(source: string): WranglerConfig {
	const errors: ParseError[] = [];
	const parsed = parse(source, errors, {
		allowTrailingComma: true,
		disallowComments: false,
	});
	if (errors.length > 0 || !isObject(parsed)) {
		throw new WranglerOverlayError(
			"source.invalid-jsonc",
			`Authored Wrangler source is not valid JSONC (error ${errors[0]?.error ?? "unknown"})`,
		);
	}

	const runtime: WranglerConfig = {};
	for (const [key, value] of Object.entries(parsed as WranglerConfig)) {
		if (STRIPPED_SOURCE_KEYS.has(key) || key === "compatibility_date") continue;
		runtime[key] = structuredClone(value);
	}
	return runtime;
}

export function assertSecretFree(value: unknown, path = "config"): void {
	if (typeof value === "string") {
		if (value.toLowerCase().includes(PASS_REFERENCE_PREFIX)) {
			throw new WranglerOverlayError(
				"secret.pass-reference",
				`${path} contains a forbidden secret-provider reference`,
			);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const [index, nested] of value.entries()) {
			assertSecretFree(nested, `${path}[${index}]`);
		}
		return;
	}
	if (!isObject(value)) return;
	for (const [key, nested] of Object.entries(value)) {
		if (SECRET_LIKE_KEY.test(key)) {
			throw new WranglerOverlayError(
				"secret.inline-value",
				`${path}.${key} looks like an inline secret value`,
			);
		}
		assertSecretFree(nested, `${path}.${key}`);
	}
}

export function compareCodeUnits(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}

function renderJson(
	value: WranglerJsonValue,
	depth = 0,
	prefixWidth = 0,
): string[] {
	if (value === null || typeof value !== "object")
		return [JSON.stringify(value)];
	if (Array.isArray(value)) {
		if (value.every((entry) => entry === null || typeof entry !== "object")) {
			// oxfmt separates inline array elements with ", "; the tracked
			// artifact must satisfy the byte-equality test AND format:check.
			const inline = `[${value.map((entry) => JSON.stringify(entry)).join(", ")}]`;
			if (prefixWidth + inline.length <= 80) return [inline];
		}
		const lines = ["["];
		for (const [index, entry] of value.entries()) {
			const rendered = renderJson(entry, depth + 1);
			lines.push(
				`${"\t".repeat(depth + 1)}${rendered[0]}`,
				...rendered.slice(1),
			);
			if (index < value.length - 1) lines[lines.length - 1] += ",";
		}
		lines.push(`${"\t".repeat(depth)}]`);
		return lines;
	}

	const entries = Object.entries(value);
	const lines = ["{"];
	for (const [index, [key, nested]] of entries.entries()) {
		const prefix = `${"\t".repeat(depth + 1)}${JSON.stringify(key)}: `;
		const rendered = renderJson(nested, depth + 1, prefix.length);
		lines.push(`${prefix}${rendered[0]}`, ...rendered.slice(1));
		if (index < entries.length - 1) lines[lines.length - 1] += ",";
	}
	lines.push(`${"\t".repeat(depth)}}`);
	return lines;
}

export function renderJsonDocument(value: WranglerJsonValue): string {
	return `${renderJson(value).join("\n")}\n`;
}

export function renderWranglerSecretNames(
	workerId: string,
	requiredSecrets: string[],
): string {
	return renderJsonDocument({
		requiredSecrets: [...requiredSecrets].sort(),
		workerId,
	});
}
