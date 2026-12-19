import type { ApiKey } from "@tedix/db/schema/api-keys";

export function mapApiKey(key: ApiKey) {
	return {
		id: key.id,
		organizationId: key.organizationId,
		name: key.name,
		description: key.description ?? null,
		keyPreview: key.keyPreview,
		purpose: key.purpose,
		scopes: key.scopes,
		descopeClientId: null,
		environment: key.environment,
		lastUsedAt: key.lastUsedAt ?? null,
		requestsThisMonth: key.requestsThisMonth ?? null,
		totalRequests: key.totalRequests ?? null,
		ipAllowlist: key.ipAllowlist ?? null,
		expiresAt: key.expiresAt ?? null,
		status: key.status,
		rotatedAt: key.rotatedAt ?? null,
		rotationScheduleDays: key.rotationScheduleDays ?? null,
		previousKeyExpiresAt: key.previousKeyExpiresAt ?? null,
		revokedAt: key.revokedAt ?? null,
		revokedBy: key.revokedBy ?? null,
		revokeReason: key.revokeReason ?? null,
		metadata: (key.metadata as Record<string, unknown> | null) ?? null,
		createdBy: key.createdBy ?? null,
		createdAt: key.createdAt ?? null,
		updatedAt: key.updatedAt ?? null,
	};
}

// Preserve the list endpoint's existing scope projection.
const listedScopes = [
	"apps:read",
	"apps:write",
	"apps:delete",
	"tools:read",
	"tools:write",
	"analytics:read",
	"adapters:read",
	"adapters:write",
	"billing:read",
	"team:read",
	"*",
] as const;
type ListedScope = (typeof listedScopes)[number];

function filterListedScopes(scopes: unknown): ListedScope[] | null {
	if (!Array.isArray(scopes)) return null;
	const filtered = scopes.filter((scope): scope is ListedScope =>
		listedScopes.includes(scope as ListedScope),
	);
	return filtered.length > 0 ? filtered : null;
}

function toStringOrNull(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (value instanceof Date) return value.toISOString();
	return null;
}

function toNumberOrNull(value: unknown): number | null {
	return typeof value === "number" ? value : null;
}

function toStringArrayOrNull(value: unknown): string[] | null {
	return Array.isArray(value)
		? value.filter((item) => typeof item === "string")
		: null;
}

function toRecordOrNull(value: unknown): Record<string, unknown> | null {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return null;
}

export function mapListedApiKey(key: ApiKey) {
	const { environment, status } = key;
	return {
		...mapApiKey(key),
		description: toStringOrNull(key.description),
		scopes: filterListedScopes(key.scopes),
		environment:
			environment === "test" || environment === "live" ? environment : null,
		lastUsedAt: toStringOrNull(key.lastUsedAt),
		requestsThisMonth: toNumberOrNull(key.requestsThisMonth),
		totalRequests: toNumberOrNull(key.totalRequests),
		ipAllowlist: toStringArrayOrNull(key.ipAllowlist),
		expiresAt: toStringOrNull(key.expiresAt),
		status:
			status === "active" || status === "revoked" || status === "expired"
				? status
				: null,
		rotatedAt: toStringOrNull(key.rotatedAt),
		rotationScheduleDays: toNumberOrNull(key.rotationScheduleDays),
		previousKeyExpiresAt: toStringOrNull(key.previousKeyExpiresAt),
		revokedAt: toStringOrNull(key.revokedAt),
		revokedBy: toStringOrNull(key.revokedBy),
		revokeReason: toStringOrNull(key.revokeReason),
		metadata: toRecordOrNull(key.metadata),
		createdBy: toStringOrNull(key.createdBy),
		createdAt: toStringOrNull(key.createdAt),
		updatedAt: toStringOrNull(key.updatedAt),
	};
}
