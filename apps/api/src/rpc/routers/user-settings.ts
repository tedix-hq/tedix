import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { isCredentialFreeLocalDemo } from "../../lib/organization-mcp-gateway-local-demo";
/**
 * Per-user OS settings: the one durable preference write the OS surface owns,
 * plus the read-only operational context it renders around it.
 *
 * Two rules this handler exists to hold:
 *
 * 1. **One store.** Preferences live in the pre-existing generic `user_configs`
 *    table (migrated, relation-mapped, OSS-classified `tenant-product`, and
 *    until now uncalled) — not a second preference table. The row is keyed by
 *    the caller's credential-resolved organization, so preferences are
 *    per-user PER TENANT, matching the per-origin `localStorage` behavior the
 *    OS shell already had on `{slug}.os.tedix.dev`.
 *
 * 2. **No second source of truth.** The context read projects only state that
 *    has no existing projection. Budgets and the effective model policy are
 *    `runtimeEntitlements.get`'s job; connections are
 *    `connections.getUserConnections`'s. Authority is not re-interpreted here
 *    either — it is computed with `userHoldsPermission`/`hasRequiredScope`,
 *    the exact predicates the request guards run.
 */

import { implement } from "@orpc/server";
import { userSettingsContract } from "@tedix/api-contract/contracts/user-settings";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { McpGranularCapabilityScopeName } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import {
	CURRENT_PRIORITIES_NAMESPACE,
	CurrentPrioritiesSchema,
	DEFAULT_OS_USER_PREFERENCES,
	type OsCallerAuthority,
	type OsPurposeStatus,
	type OsUserPreferences,
	OsUserPreferencesSchema,
	OS_PREFERENCES_NAMESPACE,
} from "@tedix/api-contract/schemas/user-settings";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { OrganizationOsThemeSchema } from "@tedix/api-contract/schemas/os-theme";
import {
	BROWSER_MCP_POLICY_VERSION,
	browserMcpScopes,
} from "@tedix/auth/browser-mcp-scopes";
import { ALL_PERMISSIONS } from "@tedix/auth/rbac-definitions";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getActivePurposeCharter } from "@tedix/db/queries/organization-purpose/charter-revisions";
import {
	getOrganizationOsTheme,
	getOrganizationProfile,
} from "@tedix/db/queries/organizations/records";
import { getUserConfig, putUserConfig } from "@tedix/db/queries/user-configs";
import {
	getAwayPeriod,
	listCoverCandidates,
	listCoveredPeriods,
	setAwayPeriod,
} from "@tedix/db/queries/work-items/away-cover";
import { withOrg } from "../org-scope";
import { getRequestOrganizationMembership } from "../org-membership";
import {
	AUTHZ,
	hasRequiredScope,
	userHoldsPermission,
} from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { humanPanelAccess } from "../human-panel-access";

const os = implement(userSettingsContract).$context<BaseContext>();

/**
 * The stable Tedix user id, and ONLY that.
 *
 * `user_configs.user_id` joins `users` (relations/tenancy.ts), so the canonical
 * id resolved from the principal-identity mapping is the correct key. Falling
 * back to the Descope `sub` when the mapping has not resolved would key a
 * second row for the same human and silently split their preferences the day
 * the mapping appeared. A machine principal, which holds no user identity at
 * all, is refused outright.
 */
function requirePreferenceUserId(context: BaseContext): string {
	if (context.userId) return context.userId;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"OS preferences belong to a Tedix user identity; this credential resolves none",
	);
}

async function isSignedInMember(
	context: BaseContext,
	organizationId: string,
	userId: string,
) {
	if (
		context.authType !== "user" ||
		!context.user?.sub ||
		context.tediId ||
		context.externalAgentPrincipalId ||
		context.ownerHostSessionId ||
		context.browserAgentSeat
	)
		return false;
	const member = await getRequestOrganizationMembership(
		context,
		organizationId,
		context.user.sub,
		{ canonicalUserId: userId, fallbackToSubject: false },
	);
	return member?.status === "active" && member.kind === "human";
}

/**
 * Machine-plane scopes as the guards see them. A human session is authorized
 * on the permission plane instead, so it reports none here rather than an
 * invented wildcard.
 */
function machineScopes(context: BaseContext): string[] {
	switch (context.authType) {
		case "apikey":
			return [...(context.apiKey?.scopes ?? [])];
		case "m2m":
			return context.serviceAccount?.scope?.split(/\s+/).filter(Boolean) ?? [];
		case "tedi":
			return [...(context.tediScopes ?? [])];
		case "service-binding":
			// A trusted service binding short-circuits `hasRequiredScope` entirely;
			// it holds no enumerable scope list, and printing one would be fiction.
			return [];
		default:
			return [];
	}
}

export function callerAuthority(context: BaseContext): OsCallerAuthority {
	const isUser = context.authType === "user";
	return {
		authType: context.authType ?? null,
		role: context.userRole ?? null,
		permissions: isUser
			? ALL_PERMISSIONS.filter((permission) =>
					permission === "platform:admin"
						? isPlatformPrincipal(context)
						: userHoldsPermission(context, permission),
				)
			: [],
		machineScopes: machineScopes(context),
		crossTenantOverrideActive: context.crossTenantOverrideActive === true,
	};
}

export function browserMcpAuthorization(context: BaseContext): {
	policyVersion: typeof BROWSER_MCP_POLICY_VERSION;
	scopes: McpGranularCapabilityScopeName[];
} {
	return {
		policyVersion: BROWSER_MCP_POLICY_VERSION,
		scopes:
			context.authType === "user"
				? browserMcpScopes((permission) =>
						userHoldsPermission(context, permission),
					)
				: [],
	};
}

const DAY_MS = 86_400_000;

/**
 * `activatedAt` + `reviewCadenceDays`. The charter stores the cadence, not a
 * due date, so this is derived — and derived only from fields the row actually
 * carries.
 */
function reviewDueAt(activatedAt: string, cadenceDays: number): string {
	const activated = Date.parse(activatedAt);
	if (Number.isNaN(activated)) return activatedAt;
	return new Date(activated + cadenceDays * DAY_MS).toISOString();
}

/**
 * The purpose charter is guarded by `settings:manage` on its own router, while
 * this projection is guarded by the broader OS read pair. Rather than widening
 * that boundary, a caller who cannot read the charter is told `restricted` —
 * so "no charter authored" and "not allowed to look" never collapse into the
 * same null.
 */
async function purposeStatus(
	context: BaseContext,
	organizationId: string,
): Promise<OsPurposeStatus> {
	const permitted =
		context.authType === "user"
			? userHoldsPermission(context, "settings:manage")
			: hasRequiredScope(context, "apps:read");
	if (!permitted) return { access: "restricted", charter: null };

	const charter = await getActivePurposeCharter(context.db, organizationId);
	if (!charter) return { access: "granted", charter: null };
	return {
		access: "granted",
		charter: {
			id: charter.id,
			version: charter.version,
			status: charter.status,
			activatedAt: charter.activatedAt,
			reviewCadenceDays: charter.reviewCadenceDays,
			reviewDueAt: reviewDueAt(charter.activatedAt, charter.reviewCadenceDays),
		},
	};
}

/**
 * A stored row is validated on the way OUT, not trusted. `user_configs.value`
 * is an untyped JSON bag, so a row written before a schema change (or by any
 * other namespace user) must not be able to hand a malformed preference set to
 * the client. An unparseable row falls back to the defaults and reports
 * `source: "default"`, which is the truth: nothing usable is stored.
 */
function parseStoredPreferences(value: unknown): OsUserPreferences | null {
	const parsed = OsUserPreferencesSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

const getPreferences = os.getPreferences
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ context }) => {
		const { organizationId } = context;
		const userId = requirePreferenceUserId(context);
		const row = await getUserConfig(context.db, {
			userId,
			namespace: OS_PREFERENCES_NAMESPACE,
			key: organizationId,
		});
		const stored = row ? parseStoredPreferences(row.value) : null;
		if (!row || !stored) {
			return {
				preferences: DEFAULT_OS_USER_PREFERENCES,
				scope: { userId, organizationId },
				source: "default" as const,
				revision: row?.revision ?? 0,
				updatedAt: row?.updatedAt ?? null,
			};
		}
		if (
			stored.autonomy &&
			!(await isSignedInMember(context, organizationId, userId))
		)
			delete stored.autonomy;
		return {
			preferences: stored,
			scope: { userId, organizationId },
			source: "stored" as const,
			revision: row.revision,
			updatedAt: row.updatedAt ?? null,
		};
	});

const updatePreferences = os.updatePreferences
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { organizationId } = context;
		const userId = requirePreferenceUserId(context);
		if (
			(input.preferences.autonomy && !input.expectedScope) ||
			(input.expectedScope &&
				(userId !== input.expectedScope.userId ||
					organizationId !== input.expectedScope.organizationId))
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Reload preferences for the signed-in member and organization.",
			);
		}
		const preferences = { ...input.preferences };
		// Older clients replace the whole presentation profile. Only a scoped
		// member edit can change or reset an existing autonomy choice.
		const key = {
			userId,
			namespace: OS_PREFERENCES_NAMESPACE,
			key: organizationId,
		};
		const prior = input.expectedRevision
			? parseStoredPreferences((await getUserConfig(context.db, key))?.value)
					?.autonomy
			: undefined;
		if (preferences.autonomy || (prior && input.expectedScope)) {
			if (!(await isSignedInMember(context, organizationId, userId))) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Agent defaults require a signed-in member of this organization.",
				);
			}
		} else if (prior) preferences.autonomy = prior;
		const result = await putUserConfig(context.db, {
			...key,
			// The contract's zod parse already stripped unknown keys, so the value
			// reaching D1 is exactly the declared preference shape.
			value: preferences,
			expectedRevision: input.expectedRevision,
		});
		if (!result.ok) {
			throw baseErrorConstructors.CONFLICT({
				message:
					"Preference revision compare-and-swap lost against a concurrent write",
				data: {
					expectedRevision: input.expectedRevision,
					currentRevision: result.currentRevision,
				},
			});
		}
		return {
			preferences: input.expectedScope ? preferences : input.preferences,
			scope: { userId, organizationId },
			source: "stored" as const,
			revision: result.row.revision,
			updatedAt: result.row.updatedAt ?? null,
		};
	});

/** Theirs alone: no agent, key or other session reads them through here. */
async function ownPrioritiesKey(context: BaseContext, organizationId: string) {
	const userId = requirePreferenceUserId(context);
	if (!(await isSignedInMember(context, organizationId, userId)))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the signed-in person can open their priorities.",
		);
	return {
		userId,
		namespace: CURRENT_PRIORITIES_NAMESPACE,
		key: organizationId,
	};
}

const getPriorities = os.getPriorities
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ context }) => {
		const key = await ownPrioritiesKey(context, context.organizationId);
		const row = await getUserConfig(context.db, key);
		const saved = CurrentPrioritiesSchema.safeParse(row?.value).data;
		return {
			text: saved?.text ?? "",
			confirmedAt: saved?.confirmedAt ?? null,
			revision: row?.revision ?? 0,
		};
	});

const savePriorities = os.savePriorities
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const key = await ownPrioritiesKey(context, context.organizationId);
		const { text, expectedRevision } = input;
		if (containsCardSecret(text))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Priorities never hold a password, key or token.",
			);
		const confirmedAt = text ? new Date().toISOString() : null;
		const result = await putUserConfig(context.db, {
			...key,
			value: confirmedAt ? { text, confirmedAt, confirmedBy: key.userId } : {},
			expectedRevision,
		});
		if (!result.ok)
			throw baseErrorConstructors.CONFLICT({
				message: "Your priorities changed in the meantime. Reload the page.",
				data: { expectedRevision, currentRevision: result.currentRevision },
			});
		return { text, confirmedAt, revision: result.row.revision };
	});

const getContext = os.getContext
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ context }) => {
		const { organizationId } = context;
		const [organization, appearance, purpose] = await Promise.all([
			getOrganizationProfile(context.db, organizationId),
			getOrganizationOsTheme(context.db, organizationId),
			purposeStatus(context, organizationId),
		]);
		if (!organization) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"The credential's organization no longer exists",
			);
		}
		const parsedAppearance = OrganizationOsThemeSchema.safeParse(appearance);
		const authority = callerAuthority(context);
		if (isCredentialFreeLocalDemo(context.env)) {
			authority.permissions = authority.permissions.filter(
				(permission) => !permission.startsWith("billing:"),
			);
		}
		return {
			organization: {
				id: organization.id,
				name: organization.name,
				slug: organization.slug,
				type: organization.type,
				descopeTenantId: organization.descopeTenantId,
				logoUrl: organization.logoUrl,
				appearance: parsedAppearance.success ? parsedAppearance.data : null,
			},
			authority,
			purpose,
			panelAccess: humanPanelAccess(context),
		};
	});

const getBrowserMcpAuthorization = os.getBrowserMcpAuthorization
	.use(withAuth)
	.use(AUTHZ.osRead)
	.handler(({ context }) => browserMcpAuthorization(context));

async function requireSignedInPerson(
	context: BaseContext,
	organizationId: string,
) {
	const userId = context.userId;
	if (!userId || !(await isSignedInMember(context, organizationId, userId)))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a signed-in person can set their own away cover",
		);
	return userId;
}

async function readAwayCover(
	context: BaseContext,
	organizationId: string,
	userId: string,
) {
	const now = new Date().toISOString();
	const [period, covered, teammates] = await Promise.all([
		getAwayPeriod(context.db, organizationId, userId, now),
		listCoveredPeriods(context.db, organizationId, userId, now),
		listCoverCandidates(context.db, organizationId, userId),
	]);
	return {
		away: period
			? { from: period.from, until: period.until, cover: period.cover }
			: null,
		covering: covered.map(({ away, cover, until }) => ({
			userId: away.userId,
			name: away.name,
			until,
			canAnswer: cover.canAnswer,
		})),
		teammates,
	};
}

const getAwayCover = os.getAwayCover
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ context }) =>
		readAwayCover(
			context,
			context.organizationId,
			await requireSignedInPerson(context, context.organizationId),
		),
	);

const setAwayCover = os.setAwayCover
	.use(withAuth)
	.use(AUTHZ.osRead)
	.use(withOrg)
	.handler(async ({ context, input }) => {
		const { organizationId } = context;
		const userId = await requireSignedInPerson(context, organizationId);
		const { away } = input;
		if (away) {
			const now = Date.now();
			const until = Date.parse(away.until);
			if (until <= now || until > now + 366 * DAY_MS)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Choose an end date within the next year.",
				);
			if (Date.parse(away.from) >= until)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The first day away must be before the last day.",
				);
			const teammates = await listCoverCandidates(
				context.db,
				organizationId,
				userId,
			);
			if (!teammates.some((person) => person.userId === away.coverUserId))
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Choose an active teammate to cover for you.",
				);
		}
		await setAwayPeriod(context.db, {
			orgId: organizationId,
			userId,
			period: away
				? {
						from: new Date(away.from).toISOString(),
						until: new Date(away.until).toISOString(),
						coverUserId: away.coverUserId,
					}
				: null,
		});
		return readAwayCover(context, organizationId, userId);
	});

export const userSettingsContractRouter = os.router({
	getAwayCover,
	setAwayCover,
	getPreferences,
	updatePreferences,
	getPriorities,
	savePriorities,
	getContext,
	getBrowserMcpAuthorization,
});
