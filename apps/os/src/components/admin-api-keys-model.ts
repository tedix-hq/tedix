/**
 * Pure helpers and types for the Admin › API keys page: row labels, the
 * calendar-day expiration policy, step-up intent parsing and the expiring-keys
 * banner sentence.
 */

import type { BadgeVariant } from "@/components/kumo/badge";
import {
	type ApiKey,
	type ApiKeyScope,
	TENANT_DELEGABLE_API_KEY_SCOPES,
} from "@tedix/api-contract/schemas/organization-api-keys";
import { formatDateTime, normalizeD1Timestamp, relativeTime } from "@/lib/time";

export type KeyAction = {
	type: "rotate" | "revoke" | "delete";
	id: string;
	name: string;
};

export function keyActionTitle(action: KeyAction | null): string {
	if (action?.type === "rotate") return `Rotate ${action.name}?`;
	if (action?.type === "revoke") return `Revoke ${action.name}?`;
	return `Delete ${action?.name ?? "API key"}?`;
}

export function keyActionDescription(action: KeyAction | null): string {
	if (action?.type === "rotate") {
		return "The current key keeps working for 24 hours. Update every service that uses it before then. If the key may have leaked, revoke it instead.";
	}
	if (action?.type === "revoke") {
		return "This key will stop working immediately. You can delete the record afterward.";
	}
	return "This permanently removes the key record. This action cannot be undone.";
}

export function keyActionLabel(action: KeyAction | null): string {
	if (action?.type === "rotate") return "Rotate key";
	if (action?.type === "revoke") return "Revoke key";
	return "Delete key";
}

/** Row timestamp: relative, D1-normalized; null input reads as absence. */
export function keyTimestampLabel(iso: string | null): string {
	return iso ? relativeTime(normalizeD1Timestamp(iso)) : "Never";
}

/**
 * Treat an expiration as a calendar-day policy, matching the Cloudflare token
 * flow. The credential remains valid through the selected UTC day rather than
 * expiring at an implicit browser-local instant.
 */
export function apiKeyExpirationDateToIso(
	value: Date | undefined,
): string | undefined {
	if (!value || Number.isNaN(value.getTime())) return undefined;
	return new Date(
		Date.UTC(
			value.getFullYear(),
			value.getMonth(),
			value.getDate(),
			23,
			59,
			59,
			999,
		),
	).toISOString();
}

export function apiKeyExpirationDateLabel(
	value: Date,
	locale?: Intl.LocalesArgument,
): string {
	return formatDateTime(value, { dateStyle: "medium" }, locale);
}

/**
 * Key issuance and rotation are step-up gated. A redirecting step-up persists
 * only mutation input; the stepped-up JWT and raw key stay in memory.
 * See `@/lib/step-up-continuation` for the one-shot guarantee.
 */
export const CREATE_API_KEY_STEP_UP_INTENT = "admin-api-keys:create";
export const ROTATE_API_KEY_STEP_UP_INTENT = "admin-api-keys:rotate";

export interface CreateKeyDraft {
	name: string;
	description: string;
	environment: "test" | "live";
	scopes: ApiKeyScope[];
}

export function parseCreateKeyDraft(payload: unknown): CreateKeyDraft | null {
	if (!payload || typeof payload !== "object") return null;
	const draft = payload as Partial<CreateKeyDraft>;
	if (typeof draft.name !== "string" || draft.name.trim() === "") return null;
	if (draft.environment !== "test" && draft.environment !== "live") return null;
	if (!Array.isArray(draft.scopes)) return null;
	const scopes = draft.scopes.filter((scope): scope is ApiKeyScope =>
		(TENANT_DELEGABLE_API_KEY_SCOPES as readonly string[]).includes(scope),
	);
	if (scopes.length === 0) return null;
	return {
		name: draft.name,
		description: typeof draft.description === "string" ? draft.description : "",
		environment: draft.environment,
		scopes,
	};
}

export interface RotateKeyIntent {
	keyId: string;
	name: string;
}

export function parseRotateKeyIntent(payload: unknown): RotateKeyIntent | null {
	if (!payload || typeof payload !== "object") return null;
	const intent = payload as Partial<RotateKeyIntent>;
	if (typeof intent.keyId !== "string" || intent.keyId === "") return null;
	return { keyId: intent.keyId, name: intent.name ?? "API key" };
}

export function scopesSummary(scopes: readonly string[] | null): string {
	if (!scopes || scopes.length === 0) return "--";
	if (scopes.includes("*")) return "Full access";
	return `${scopes.length} scope${scopes.length > 1 ? "s" : ""}`;
}

export function apiKeyStatusVariant(status: ApiKey["status"]): BadgeVariant {
	if (status === "active" || status === null) return "success";
	if (status === "revoked") return "error";
	return "secondary";
}

type ExpiringKey = ApiKey & {
	warningType: "expiring" | "rotation_overdue";
};

/** One sentence for the expiring-keys banner; null when nothing needs action. */
export function expiringKeysSummary(
	keys: readonly Pick<ExpiringKey, "name" | "warningType">[],
	withinDays: number,
): string | null {
	if (keys.length === 0) return null;
	const expiring = keys.filter((key) => key.warningType === "expiring");
	const overdue = keys.filter((key) => key.warningType === "rotation_overdue");
	const parts: string[] = [];
	if (expiring.length > 0) {
		parts.push(
			`${expiring.map((key) => key.name).join(", ")} ${expiring.length === 1 ? "expires" : "expire"} within ${withinDays} days`,
		);
	}
	if (overdue.length > 0) {
		parts.push(
			`${overdue.map((key) => key.name).join(", ")} ${overdue.length === 1 ? "is" : "are"} overdue for rotation`,
		);
	}
	return `${parts.join("; ")}.`;
}

export const API_KEY_ENVIRONMENT_LABELS = {
	test: "Test",
	live: "Live",
} as const satisfies Record<"test" | "live", string>;

export type ApiKeyFilter = {
	status?: "active" | "revoked" | "expired";
	environment?: "test" | "live";
};

/**
 * Least-privilege starting point: read-only across the surfaces a key is
 * normally minted for. Every write scope is an explicit opt-in. The API
 * refuses `["*"]` from any non-platform caller (`assertDelegatableApiKeyScopes`),
 * so a wildcard default would break key creation for ordinary tenant admins.
 */
export const DEFAULT_KEY_SCOPES = [
	"apps:read",
	"analytics:read",
] as const satisfies readonly ApiKeyScope[];
