import type { CloudflareResource } from "./cloudflare-resource-schema";
import type { Coordinate } from "./coordinate-schema";
import type { ApiClient, ApiResult } from "./provision-client";
import type { InstallationManifest } from "./schema";

/**
 * How each manifest resource kind materializes. Every schema kind MUST be
 * listed — the Record fails compilation when a kind is added without deciding
 * its provisioning path, mirroring the preflight's fail-closed ratchet.
 *
 * - "api": creatable/adoptable through the Cloudflare REST API here
 * - "deploy-owned": materialized by deploying the Workers that declare it
 *   (Durable Object namespaces, Workflows, services, assets, containers)
 * - "capability": account-level product with no per-resource creation;
 *   availability is already proven by the preflight
 * - "operator-required": creation needs operator-held secrets (Hyperdrive
 *   origin credentials), so the provisioner only verifies presence
 */
export const PROVISIONING_PATHS: Record<
	CloudflareResource["kind"],
	"api" | "deploy-owned" | "capability" | "operator-required"
> = {
	ai: "capability",
	assets: "deploy-owned",
	browser: "capability",
	container: "deploy-owned",
	d1: "api",
	"durable-object": "deploy-owned",
	hyperdrive: "operator-required",
	kv: "api",
	queue: "api",
	r2: "api",
	service: "deploy-owned",
	vectorize: "api",
	workflow: "deploy-owned",
};

function coordinateValue(coordinate: Coordinate): string | undefined {
	return coordinate.state === "resolved" ? coordinate.value : undefined;
}

function coordinateKey(coordinate: Coordinate): string | undefined {
	return coordinate.state === "unresolved" ? coordinate.key : undefined;
}

/** Deterministic name for a create-provisioned resource without a resolved one. */
function derivedName(
	manifest: InstallationManifest,
	resource: CloudflareResource,
): string {
	return `${manifest.organization.key}-${resource.id}`;
}

interface ApiKindPlan {
	/** Name (or id for adopt-by-id kinds) addressed on the account. */
	subject: string;
	exists: (api: ApiClient) => Promise<ApiResult & { foundId?: string }>;
	create: (api: ApiClient) => Promise<ApiResult & { createdId?: string }>;
	/** Coordinate resolutions once the resource id/name is known. */
	resolutions: (
		materializedId: string,
	) => Array<{ key: string; value: string }>;
}

export function apiKindPlan(
	manifest: InstallationManifest,
	resource: CloudflareResource,
): ApiKindPlan {
	switch (resource.kind) {
		case "d1": {
			const name = resource.databaseName;
			const idKey = coordinateKey(resource.databaseId);
			return {
				subject: name,
				exists: async (api) => {
					const listed = await api.get(
						`/d1/database?name=${encodeURIComponent(name)}`,
					);
					const match = Array.isArray(listed.result)
						? (listed.result as Array<{ name?: string; uuid?: string }>).find(
								(row) => row.name === name,
							)
						: undefined;
					return { ...listed, foundId: match?.uuid };
				},
				create: async (api) => {
					const created = await api.post("/d1/database", { name });
					const row = created.result as { uuid?: string } | undefined;
					return { ...created, createdId: row?.uuid };
				},
				resolutions: (id) => (idKey ? [{ key: idKey, value: id }] : []),
			};
		}
		case "r2": {
			const name =
				coordinateValue(resource.bucketName) ?? derivedName(manifest, resource);
			const nameKey = coordinateKey(resource.bucketName);
			return {
				subject: name,
				exists: async (api) => {
					const got = await api.get(`/r2/buckets/${encodeURIComponent(name)}`);
					return { ...got, foundId: got.ok ? name : undefined };
				},
				create: async (api) => {
					const created = await api.post("/r2/buckets", { name });
					return { ...created, createdId: created.ok ? name : undefined };
				},
				resolutions: (id) => (nameKey ? [{ key: nameKey, value: id }] : []),
			};
		}
		case "kv": {
			const title = derivedName(manifest, resource);
			const resolvedId = coordinateValue(resource.namespaceId);
			const idKey = coordinateKey(resource.namespaceId);
			return {
				subject: resolvedId ?? title,
				exists: async (api) => {
					if (resolvedId) {
						const got = await api.get(
							`/storage/kv/namespaces/${encodeURIComponent(resolvedId)}`,
						);
						return { ...got, foundId: got.ok ? resolvedId : undefined };
					}
					const listed = await api.get("/storage/kv/namespaces?per_page=100");
					const match = Array.isArray(listed.result)
						? (listed.result as Array<{ id?: string; title?: string }>).find(
								(row) => row.title === title,
							)
						: undefined;
					return { ...listed, foundId: match?.id };
				},
				create: async (api) => {
					const created = await api.post("/storage/kv/namespaces", { title });
					const row = created.result as { id?: string } | undefined;
					return { ...created, createdId: row?.id };
				},
				resolutions: (id) => (idKey ? [{ key: idKey, value: id }] : []),
			};
		}
		case "queue": {
			const name =
				coordinateValue(resource.queueName) ?? derivedName(manifest, resource);
			const nameKey = coordinateKey(resource.queueName);
			return {
				subject: name,
				exists: async (api) => {
					const listed = await api.get("/queues?per_page=100");
					const match = Array.isArray(listed.result)
						? (listed.result as Array<{ queue_name?: string }>).find(
								(row) => row.queue_name === name,
							)
						: undefined;
					return { ...listed, foundId: match ? name : undefined };
				},
				create: async (api) => {
					const created = await api.post("/queues", { queue_name: name });
					return { ...created, createdId: created.ok ? name : undefined };
				},
				resolutions: (id) => (nameKey ? [{ key: nameKey, value: id }] : []),
			};
		}
		case "vectorize": {
			const name =
				coordinateValue(resource.indexName) ?? derivedName(manifest, resource);
			const nameKey = coordinateKey(resource.indexName);
			return {
				subject: name,
				exists: async (api) => {
					const got = await api.get(
						`/vectorize/v2/indexes/${encodeURIComponent(name)}`,
					);
					return { ...got, foundId: got.ok ? name : undefined };
				},
				create: async (api) => {
					const created = await api.post("/vectorize/v2/indexes", {
						name,
						config: {
							dimensions: resource.dimensions,
							metric: resource.metric,
						},
					});
					return { ...created, createdId: created.ok ? name : undefined };
				},
				resolutions: (id) => (nameKey ? [{ key: nameKey, value: id }] : []),
			};
		}
		default:
			throw new Error(`resource kind ${resource.kind} has no API plan`);
	}
}
