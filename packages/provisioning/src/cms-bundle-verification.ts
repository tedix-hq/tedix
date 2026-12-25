import { getCmsBundle } from "@tedix/db/queries/cms-control-plane/bundles";
import { cmsQueryDb } from "@tedix/db/queries/cms-control-plane/client";
import { readCmsBundle, type CmsBundle } from "./cms-bundle";
import type { CmsBundlesBindings } from "./cms-bundle-bindings";

/** Read the immutable compiled target before changing the active bundle pointer. */
export interface VerifiedTenantBundle {
	bundle?: CmsBundle;
	id?: string;
	error?: string;
	etag?: string;
	r2Prefix?: string;
	modules?: string[];
}

export async function verifyTenantBundleDirectDo(
	bindings: CmsBundlesBindings,
	slug: string,
	version: number,
): Promise<VerifiedTenantBundle> {
	const stored = await getCmsBundle(
		cmsQueryDb(bindings.platformDb),
		slug,
		version,
	);
	const row = stored
		? { ...stored, modulesJson: JSON.stringify(stored.modulesJson) }
		: null;
	if (!row) return { error: `version ${version} not found for ${slug}` };
	const incompatible = (reason: string) => ({
		error: `version ${version} for ${slug} cannot activate: ${reason}`,
	});
	if (row.r2Prefix !== `${slug}/v${version}/`)
		return incompatible("bundle prefix does not match tenant and version");
	try {
		const modules = JSON.parse(row.modulesJson) as unknown;
		if (
			!Array.isArray(modules) ||
			modules.some((module) => typeof module !== "string") ||
			!modules.includes(row.mainModule)
		)
			return incompatible("invalid module catalog");
		const bundle = await readCmsBundle(bindings.bundlesBucket, row.r2Prefix, {
			mainModule: row.mainModule,
			modules,
		});
		const configs = modules.filter((module) =>
			/^chunks\/config_[^/]+\.mjs$/.test(module),
		);
		const dialects = modules.filter((module) =>
			/^chunks\/dialect_[^/]+\.mjs$/.test(module),
		);
		if (configs.length === 0 || dialects.length === 0)
			return incompatible("compiled database adapter is missing");
		const read = async (module: string) => bundle.modules[module]!.js;
		const compiledVersion = await readCompiledEmdashVersion(modules, read);
		if (!isSupportedCompiledEmdashVersion(compiledVersion))
			return incompatible(
				`compiled Emdash ${compiledVersion} is no longer supported`,
			);
		const configSources = await Promise.all(configs.map(read));
		const dialectSources = await Promise.all(dialects.map(read));
		const databases = configSources
			.filter((source) => source.includes("virtual:emdash/config"))
			.map((source) => readCompiledDatabaseDescriptor(source));
		if (databases.length !== 1)
			return incompatible("ambiguous database config");
		const database = databases[0];
		if (
			!database ||
			database.type !== "sqlite" ||
			database.supportsRequestScope !== true ||
			!String(database.entrypoint).endsWith(
				"/src/lib/worker-loader-do-sql-runtime.ts",
			) ||
			!database.config ||
			database.config.binding !== "DB_DO" ||
			database.config.name !== slug
		)
			return incompatible(
				"database config is not the direct tenant DO adapter",
			);
		if (
			!dialectSources.some(
				(source) =>
					source.includes("binding.query") &&
					source.includes("binding.batchQuery"),
			) ||
			dialectSources.some((source) => source.includes("idFromName"))
		)
			return incompatible(
				"compiled dialect does not use direct DO query/batch",
			);
		return {
			id: row.id,
			etag: row.etag,
			r2Prefix: row.r2Prefix,
			modules,
			bundle,
		};
	} catch (cause) {
		return incompatible(
			cause instanceof Error
				? cause.message
				: "compiled bundle could not be verified",
		);
	}
}

export async function readCompiledEmdashVersion(
	modules: string[],
	read: (module: string) => Promise<string>,
): Promise<string> {
	// Emdash 1.8 ships `version.mjs`, which compiles to `version_*`; earlier
	// releases compile to `version-*`. Emdash 1.5 also emits a `version-*` chunk
	// for site-settings revisions; only the release chunk declares `VERSION`.
	const candidates = modules.filter((module) =>
		/^chunks\/version[-_][^/]+\.mjs$/.test(module),
	);
	const versions: string[] = [];
	for (const module of candidates) {
		for (const match of (await read(module)).matchAll(
			/\b(?:var|let|const)\s+VERSION\s*=\s*["']([^"']+)["']/g,
		))
			versions.push(match[1]!);
	}
	if (versions.length !== 1)
		throw new Error("compiled Emdash version is missing or ambiguous");
	return versions[0]!;
}

export function isSupportedCompiledEmdashVersion(version: string): boolean {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(version);
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	return major > 0 || minor >= 39;
}

function readCompiledDatabaseDescriptor(source: string): {
	type?: unknown;
	entrypoint?: unknown;
	supportsRequestScope?: unknown;
	config?: { binding?: unknown; name?: unknown };
} | null {
	const marker = source.indexOf("virtual:emdash/config");
	const match =
		marker < 0 ? null : /"database"\s*:\s*\{/.exec(source.slice(marker));
	if (!match) return null;
	const start = marker + match.index + match[0].lastIndexOf("{");
	let depth = 0;
	let quoted = false;
	let escaped = false;
	for (let index = start; index < source.length; index++) {
		const char = source[index];
		if (quoted) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0)
			return JSON.parse(source.slice(start, index + 1));
	}
	return null;
}
