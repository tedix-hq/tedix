import type { Env } from "./env";
import type { TenantBundle } from "@tedix/db/schema/tenant-bundles";
import {
	getActiveTenantBundle,
	listActiveTenantBundles,
	listTenantBundles,
} from "@tedix/db/queries/tenant-bundles";
import { cmsDb, cmsQueryDb } from "./core-store";
import type { ParentSpans } from "./tenant-timing";
import { type CmsBundle, readCmsBundle } from "@tedix/provisioning/cms-bundle";

// ── Active bundle lookup ──────────────────────────────────────────

export async function lookupActiveBundle(
	env: Env,
	slug: string,
): Promise<TenantBundle | null> {
	return getActiveTenantBundle(cmsDb(env), slug);
}

export async function listActiveBundles(env: Env): Promise<TenantBundle[]> {
	return listActiveTenantBundles(cmsDb(env));
}

export interface RecoveryBundleIdentity {
	slug: string;
	version: number;
	etag: string;
}

/** Recovery refuses duplicate active rows hidden by normal serving's LIMIT 1. */
export async function lookupUniqueRecoveryBundle(
	env: Env,
	slug: string,
): Promise<RecoveryBundleIdentity | null> {
	const versions = await listTenantBundles(cmsQueryDb(env), slug);
	const active = versions.filter((version) => version.isActive);
	return active.length === 1
		? { slug, version: active[0]!.version, etag: active[0]!.etag }
		: null;
}

// ── Bundle assembly ───────────────────────────────────────────────

export async function loadBundleModules(
	env: Env,
	r2Prefix: string,
	opts: { spans?: ParentSpans } = {},
): Promise<CmsBundle> {
	const packed = await readCmsBundle(env.TENANT_BUNDLES, r2Prefix);
	if (opts.spans) {
		opts.spans["bundle.packed"] = 1;
		opts.spans["bundle.packedGzip"] = 1;
	}
	return packed;
}

export const TENANT_RUNTIME_ENTRYPOINT_MODULE =
	"__tedix_cms_runtime_entrypoint.mjs";

type BundleDatabaseAdapter = "d1" | "durableObjects" | "unknown";

export type BundleDatabaseAdapterReport = {
	adapter: BundleDatabaseAdapter;
	evidence: string[];
};

/**
 * Read the database adapter from the bundle's compiled `virtual:emdash/config`
 * module: `"database": { "entrypoint": "<module>", "config": { "binding": … } }`.
 * Astro emits that object pretty-printed, so match on whitespace-tolerant
 * patterns rather than exact minified strings.
 */
export function detectBundleDatabaseAdapter(
	modules: Record<string, { js: string }>,
): BundleDatabaseAdapterReport {
	const evidence = new Set<string>();
	for (const module of Object.values(modules)) {
		const entrypoint = module.js.match(
			/"database"\s*:\s*\{\s*"entrypoint"\s*:\s*"([^"]+)"/,
		)?.[1];
		if (entrypoint) evidence.add(`entrypoint "${entrypoint}"`);
		if (/"binding"\s*:\s*"DB_DO"/.test(module.js)) {
			evidence.add('binding "DB_DO"');
		}
	}

	const evidenceList = Array.from(evidence).sort();
	if (
		evidenceList.some(
			(item) => item.includes("do-sql") || item === 'binding "DB_DO"',
		)
	) {
		return { adapter: "durableObjects", evidence: evidenceList };
	}
	if (evidenceList.some((item) => item.includes("/db/d1"))) {
		return { adapter: "d1", evidence: evidenceList };
	}
	return { adapter: "unknown", evidence: evidenceList };
}

export function tenantRuntimeEntrypointModule(mainModule: string): {
	js: string;
} {
	return {
		js: `
import { WorkerEntrypoint } from "cloudflare:workers";
import tenantHandler from ${JSON.stringify(mainModule)};

export default class TenantRuntimeEntrypoint extends WorkerEntrypoint {
	async fetch(request) {
		if (typeof tenantHandler.fetch !== "function") {
			return new Response("Tenant bundle has no fetch handler", { status: 500 });
		}
		try {
			const response = await tenantHandler.fetch(request, this.env, this.ctx);
			const contentType = response.headers.get("content-type") ?? "";
			if (!response.body || !(
				contentType.startsWith("text/html") ||
				contentType.startsWith("application/xml") ||
				contentType.startsWith("text/xml") ||
				contentType.startsWith("application/json") ||
				response.status >= 400
			)) return response;
			// Drain render errors before the Loader stream boundary strips their details.
			return new Response(await response.arrayBuffer(), response);
		} catch (error) {
			const details = [];
			let current = error;
			for (let depth = 0; current && depth < 4; depth++) {
				details.push(current instanceof Error
					? current.name + ": " + (current.message || "(empty message)")
					: String(current));
				current = current instanceof Error ? current.cause : undefined;
			}
			throw new Error("Tenant response failed: " + (details.join("; caused by ") || String(error)).slice(0, 4096));
		}
	}

	// Starting this isolate evaluates only module scope, where Workers forbid
	// I/O, so the cron fanout can prove the bundle loads before taking a permit.
	ready() {
		return true;
	}

	async scheduled(controller, completed) {
		if (typeof tenantHandler.scheduled !== "function") {
			await completed?.();
			return { ok: true };
		}
		const pending = new Set();
		let waitUntilFailed = false;
		let waitUntilError;
		const tenantCtx = new Proxy(this.ctx, {
			get(target, key) {
				if (key === "waitUntil") {
					return (promise) => {
						const tracked = Promise.resolve(promise).then(
							() => pending.delete(tracked),
							(error) => {
								pending.delete(tracked);
								if (!waitUntilFailed) {
									waitUntilFailed = true;
									waitUntilError = error;
								}
							},
						);
						pending.add(tracked);
						target.waitUntil(promise);
					};
				}
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		let handlerFailed = false;
		let handlerError;
		try {
			await tenantHandler.scheduled(controller, this.env, tenantCtx);
		} catch (error) {
			handlerFailed = true;
			handlerError = error;
		}
		while (pending.size > 0) await Promise.all(pending);
		await completed?.();
		if (handlerFailed) return { ok: false, error: String(handlerError) };
		if (waitUntilFailed) return { ok: false, error: String(waitUntilError) };
		return { ok: true };
	}
}
`,
	};
}
