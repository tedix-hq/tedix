/**
 * Durable per-user OS settings, and the read-only operational context the
 * settings surface renders beside them.
 *
 * Two halves with deliberately different authorities:
 *
 * 1. **Preferences** — the only thing a settings surface WRITES. Personal
 *    presentation and conversational defaults, persisted in the generic
 *    `user_configs` store under `namespace = "os.preferences"` with the
 *    caller's organization id as the key. Nothing here is policy: a stored
 *    `conversationModelRef` is a request, not a grant, and the runtime's
 *    admission path still decides whether that model may run.
 *
 * 2. **Context** — a read-only projection assembled from the canonical readers
 *    other surfaces already use. It duplicates no source of truth: budgets and
 *    the effective model policy stay owned by `runtimeEntitlements.get`, and
 *    connections stay owned by `connections.getUserConnections`. What lives
 *    here is exactly the state with no existing projection — tenant identity
 *    resolved from the CREDENTIAL, the caller's effective authority on both
 *    authorization planes, and the purpose charter's status.
 */

import * as z from "zod";
import { ModelReasoningEffortSchema, ModelRefSchema } from "./model-catalog";
import { OrganizationOsThemeSchema } from "./os-theme";

// =============================================================================
// PREFERENCES
// =============================================================================

export const OsThemePreferenceSchema = z.enum(["system", "light", "dark"]);

export const OsDensityPreferenceSchema = z.enum(["comfortable", "compact"]);

/**
 * Motion and contrast are TRI-state, not booleans: the OS already honors the
 * `prefers-reduced-motion` / `prefers-contrast` media queries, so "I never
 * chose" and "I explicitly chose the non-reduced option" are different states
 * and collapsing them into `false` would silently override the operating
 * system's own accessibility setting.
 */
export const OsMotionPreferenceSchema = z.enum(["system", "full", "reduced"]);

export const OsContrastPreferenceSchema = z.enum(["system", "high"]);

function isCanonicalLocale(value: string): boolean {
	try {
		return Intl.getCanonicalLocales(value).length === 1;
	} catch {
		return false;
	}
}

function isResolvableTimeZone(value: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: value });
		return true;
	} catch {
		return false;
	}
}

/**
 * A real BCP-47 tag, proved by `Intl.getCanonicalLocales` rather than by a
 * regex that would wave `en-ZZZZZZ` through and then break every formatter
 * downstream. Available in every runtime this contract loads in (workerd,
 * Node, browsers).
 */
export const OsLocaleSchema = z
	.string()
	.trim()
	.min(2)
	.max(35)
	.refine(isCanonicalLocale, {
		message: "locale must be a canonical BCP-47 language tag (e.g. `es-MX`)",
	});

/** A real IANA zone, proved by constructing a formatter with it. */
export const OsTimeZoneSchema = z
	.string()
	.trim()
	.min(1)
	.max(64)
	.refine(isResolvableTimeZone, {
		message:
			"timezone must be an IANA time zone identifier (e.g. `America/Mexico_City`)",
	});

/**
 * Deliberately just motion and contrast. A text-scale control was considered
 * and DROPPED: the OS stylesheet sizes in absolute pixels, so no root-level
 * scale would have moved a single glyph, and a toggle that changes nothing is
 * worse than an absent one. Both preferences here are applied by real
 * stylesheet rules keyed on `data-motion` / `data-contrast`.
 */
export const OsAccessibilityPreferencesSchema = z.object({
	motion: OsMotionPreferenceSchema,
	contrast: OsContrastPreferenceSchema,
});

/**
 * Signal subscriptions stored on the user's profile.
 *
 * HONEST SCOPE: these are persisted preferences with NO delivery engine behind
 * them yet — no OS notification centre, no email digest, no push. They are
 * stored so the preference survives, and the surface that renders them says so
 * rather than implying a delivery that does not happen. Wiring a consumer is
 * tracked separately; do not read these as evidence a notification was sent.
 */
export const OsNotificationPreferencesSchema = z.object({
	approvals: z
		.boolean()
		.describe("Approval requests awaiting this operator's decision"),
	runFailures: z.boolean().describe("Runs that terminate in a failed state"),
	budgetAlerts: z
		.boolean()
		.describe("Runtime admission blocks caused by budget or entitlement state"),
});

/** The `user_configs` namespace that holds {@link OsUserPreferencesSchema}, keyed by organization id. */
export const OS_PREFERENCES_NAMESPACE = "os.preferences";

/** The `user_configs` namespace that holds {@link CurrentPrioritiesSchema}, keyed by organization id. */
export const CURRENT_PRIORITIES_NAMESPACE = "person.priorities";
export const CURRENT_PRIORITIES_MAX_CHARS = 1_000;

/**
 * What one person says matters most now. It is theirs alone: a tedi reads it
 * only in a chat nobody else can open.
 */
export const CurrentPrioritiesSchema = z.object({
	text: z.string().trim().min(1).max(CURRENT_PRIORITIES_MAX_CHARS),
	confirmedAt: z.iso.datetime(),
	/** The person's user id. Only they can confirm their own priorities. */
	confirmedBy: z.string().min(1),
});
export type CurrentPriorities = z.infer<typeof CurrentPrioritiesSchema>;

/** Items a decision card may show in its context strip; at most three render. */
export const DecisionCardContextItemSchema = z.enum([
	"last_decision",
	"source",
	"due",
	"asker",
	"stakes",
]);

const cardTypeKey = z.string().min(1).max(100);
const perCardType = <T extends z.ZodType>(value: T) =>
	z
		.record(cardTypeKey, value)
		.refine((record) => Object.keys(record).length <= 50, {
			message: "At most 50 card types",
		});

/**
 * How one person reads decision cards. Display only: none of it approves,
 * sends or changes what an option does. "auto" lets Tedix pick the recommended
 * answer of an easy-to-undo card the person is looking at, after a visible pause.
 */
export const DecisionCardPreferencesSchema = z.object({
	density: z.enum(["compact", "full"]).optional(),
	writingStyle: z
		.string()
		.trim()
		.max(3000)
		.optional()
		.describe(
			"This person's writing preferences for cards, reminders and feed summaries; display only",
		),
	language: OsLocaleSchema.nullable()
		.optional()
		.describe("Language new card summaries are written in; null is English"),
	contextItems: perCardType(
		z.array(DecisionCardContextItemSchema).max(3),
	).optional(),
	decideForMe: perCardType(z.enum(["ask", "suggest", "auto"])).optional(),
	contextStats: perCardType(
		z.partialRecord(
			DecisionCardContextItemSchema,
			z.object({
				shown: z.number().int().min(0),
				opened: z.number().int().min(0),
			}),
		),
	)
		.optional()
		.describe(
			"Learned from use: how often each strip item was shown and opened",
		),
});
export type DecisionCardPreferences = z.infer<
	typeof DecisionCardPreferencesSchema
>;

export const PERSONAL_DEFAULT_KEYS = [
	"routineChat",
	"backgroundWork",
	"privateLearning",
] as const;
export const PERSONAL_AGENT_DEFAULTS = {
	routineChat: {
		title: "Routine chat actions",
		mode: "ask_for_changes",
		label: "Ask for changes",
		description:
			"Let routine reads proceed. Changes, connected accounts and sensitive tools keep their review steps.",
	},
	backgroundWork: {
		title: "Independent background work",
		mode: "auto",
		label: "Start eligible tasks",
		description:
			"Let chat start or schedule eligible tasks. Workspace access, project permissions and Work admission still apply.",
	},
	privateLearning: {
		title: "Private memory learning",
		mode: "automatic",
		label: "Automatic when allowed",
		description:
			"Save eligible lessons in a workspace only you can open. An explicit workspace memory mode or required review takes precedence.",
	},
} as const;

export const OsUserPreferencesSchema = z.object({
	autonomy: z
		.partialRecord(z.enum(PERSONAL_DEFAULT_KEYS), z.literal(true))
		.optional(),
	theme: OsThemePreferenceSchema,
	density: OsDensityPreferenceSchema,
	locale: OsLocaleSchema.nullable().describe(
		"Null follows the browser's own locale; the OS never guesses a stored one",
	),
	timezone: OsTimeZoneSchema.nullable().describe(
		"Null follows the browser's resolved zone; the OS never guesses a stored one",
	),
	accessibility: OsAccessibilityPreferencesSchema,
	notifications: OsNotificationPreferencesSchema,
	activityOverviewScope: z.enum(["following", "all"]).optional(),
	activityFeed: z
		.object({
			projectIds: z.array(z.uuid()).max(100),
			mutedClasses: z.array(z.string().min(1).max(100)).max(100),
			preferredClasses: z.array(z.string().min(1).max(100)).max(100),
			lastSeenAt: z.iso.datetime().nullable(),
			hiddenIds: z.array(z.string().min(1).max(200)).max(2000).optional(),
			pinnedIds: z.array(z.string().min(1).max(200)).max(2000).optional(),
			budgetDay: z.string().max(10).optional(),
			shownIds: z.array(z.string().min(1).max(200)).max(100).optional(),
		})
		.optional()
		.describe(
			"Personal feed filters and reactions, scoped by the existing per-user, per-organization preference row; never authorization",
		),
	// Chat membership comes from the chat index. Only its position lives here.
	sidebarPins: z
		.array(
			z.discriminatedUnion("kind", [
				z.object({ kind: z.literal("chat"), id: z.string().min(1).max(240) }),
				z.object({
					kind: z.literal("workspaceApp"),
					workspaceId: z.uuid(),
					id: z.uuid(),
					title: z.string().min(1).max(256),
				}),
				z.object({
					kind: z.enum(["file", "app", "tedi"]),
					id: z.uuid(),
					title: z.string().min(1).max(256),
				}),
			]),
		)
		.max(200)
		.optional(),
	workViews: z
		.array(
			z.object({
				id: z.uuid(),
				name: z.string().trim().min(1).max(80),
				search: z.record(z.string().max(40), z.string().max(300)),
			}),
		)
		.max(30)
		.optional(),
	decisionCards: DecisionCardPreferencesSchema.optional().describe(
		"How this person reads decision cards; display only, never authorization",
	),
	conversationModelRef: ModelRefSchema.nullable().describe(
		"Preferred model for this operator's own conversations, as `<provider>/<model-id>`. A REQUEST, not a grant: the runtime's admission path still applies the organization and tedi model policy, so a stored ref can be refused at turn time. Null defers to the workspace default.",
	),
	conversationReasoningEffort: ModelReasoningEffortSchema.nullable().optional(),
	suggestNextMessage: z
		.boolean()
		.optional()
		.describe(
			"Whether chat suggests this person's next message after a reply. Unset means on.",
		),
	recentModelRefs: z
		.array(ModelRefSchema)
		.max(5)
		.optional()
		.describe(
			"Chat models this person picked last, newest first; the picker lists them near the top. Display order only, never a grant.",
		),
	favoriteModelRefs: z
		.array(ModelRefSchema)
		.max(50)
		.optional()
		.describe(
			"Chat models this person starred; the picker lists them first. Display order only, never a grant.",
		),
	conversationTediId: z
		.uuid()
		.nullable()
		.optional()
		.describe(
			"Agent preference for new personal chats. Null chooses the workspace agent; the stored ID grants no access to a tedi.",
		),
});
export type OsUserPreferences = z.infer<typeof OsUserPreferencesSchema>;

/**
 * The preference set a user who never saved anything is treated as holding.
 *
 * Exported so the server, the tests, and the zero-account fixture lane cannot
 * disagree about what "unset" renders as. Every value is a follow-the-system
 * or least-surprising default — none of them assert a choice the user made,
 * which is why the read also reports `source`.
 */
export const DEFAULT_OS_USER_PREFERENCES: OsUserPreferences = {
	theme: "system",
	density: "comfortable",
	locale: null,
	timezone: null,
	accessibility: { motion: "system", contrast: "system" },
	notifications: { approvals: true, runFailures: true, budgetAlerts: true },
	conversationModelRef: null,
};

/**
 * `stored` means these exact values came out of D1. `default` means no row
 * exists and the payload is {@link DEFAULT_OS_USER_PREFERENCES} — the two are
 * kept distinguishable so a surface never reports a default back as the user's
 * choice.
 */
export const OsPreferencesSourceSchema = z.enum(["stored", "default"]);

export const PreferenceScopeSchema = z.object({
	userId: z.string(),
	organizationId: z.string(),
});

export const OsUserPreferencesStateSchema = z.object({
	scope: PreferenceScopeSchema.optional(),
	preferences: OsUserPreferencesSchema,
	source: OsPreferencesSourceSchema,
	revision: z
		.number()
		.int()
		.min(0)
		.describe(
			"Compare-and-swap token. 0 means nothing is stored; pass it back as expectedRevision on the next write.",
		),
	updatedAt: z
		.string()
		.nullable()
		.describe("Last write timestamp; null when nothing is stored"),
});
export type OsUserPreferencesState = z.infer<
	typeof OsUserPreferencesStateSchema
>;

// =============================================================================
// OPERATIONAL CONTEXT (READ-ONLY)
// =============================================================================

/**
 * The closed set of tenant RBAC permissions the API's guards evaluate.
 *
 * Mirrors `Permission` in `@tedix/auth/rbac-definitions`, which this package
 * cannot import (the dependency runs the other way).
 * `packages/auth/src/rbac.test.ts` asserts the two sets are identical, so a
 * permission added there without being added here fails a test instead of silently disappearing from every projection.
 */
export const OrganizationPermissionSchema = z.enum([
	"apps:create",
	"apps:read",
	"apps:update",
	"apps:delete",
	"tedis:create",
	"tedis:read",
	"tedis:update",
	"tedis:delete",
	"secrets:manage",
	"integrations:manage",
	"api_keys:manage",
	"team:read",
	"team:manage",
	"billing:read",
	"billing:manage",
	"settings:manage",
	"analytics:read",
	"catalog:manage",
	"platform:admin",
	"os:read",
	"os:author",
	"os:run",
	"os:publish",
	"os:approve",
	"os:admin",
]);
export type OrganizationPermission = z.infer<
	typeof OrganizationPermissionSchema
>;

export const OsContextOrganizationSchema = z.object({
	id: z.uuid(),
	name: z.string(),
	slug: z
		.string()
		.describe(
			"Credential-derived slug. Administration deep links MUST be built from this, never from the hostname the shell was served on — every `*.os.tedix.dev` label resolves, so a hostname-derived link can point at a tenant the caller has no membership in.",
		),
	type: z
		.string()
		.describe(
			"`personal` for an auto-created workspace, otherwise `organization`",
		),
	descopeTenantId: z
		.string()
		.nullable()
		.describe(
			"Canonical identity-provider tenant for organization-bound authentication flows; null only for an unmapped legacy organization",
		),
	logoUrl: z
		.string()
		.nullable()
		.describe(
			"Lifecycle: `organizations.logo_url` is nullable and no upload is required at creation, so null means no logo has been set — never a failed read",
		),
	appearance: OrganizationOsThemeSchema.nullable().describe(
		"Published organization appearance profile; null uses the Tedix product theme",
	),
});

export const OsCallerAuthTypeSchema = z.enum([
	"user",
	"m2m",
	"apikey",
	"tedi",
	"service-binding",
]);

/**
 * The caller's effective authority on BOTH authorization planes, computed with
 * the same predicates the request guards use — not a second interpretation of
 * the token.
 *
 * `permissions` is the human RBAC plane and is empty for machine principals,
 * which are authorized by scope instead; `machineScopes` is the machine plane
 * and is empty for a human session. Empty means "this plane does not apply to
 * this principal", which is why both are reported rather than merged into one
 * flat list that would misrepresent how the caller was actually admitted.
 */
export const OsCallerAuthoritySchema = z.object({
	authType: OsCallerAuthTypeSchema.nullable().describe(
		"Authority: the credential class the guards admitted this request under. Null only when no authentication mode resolved one, which the procedure's guard already refuses — it is never a mode this projection failed to name",
	),
	role: z
		.string()
		.nullable()
		.describe(
			"Membership role resolved for this organization; null when the principal holds no membership row",
		),
	permissions: z.array(OrganizationPermissionSchema),
	machineScopes: z.array(z.string()),
	crossTenantOverrideActive: z
		.boolean()
		.describe(
			"True when org scope came from an `X-Tedix-Tenant-Id` override. The token's own role/permission claims belong to a different tenant and are ignored under it, so `permissions` here reflects the membership role alone.",
		),
});
export type OsCallerAuthority = z.infer<typeof OsCallerAuthoritySchema>;

export const OsPurposeCharterStatusSchema = z.object({
	id: z.uuid(),
	version: z.number().int().positive(),
	status: z.enum(["active", "superseded"]),
	activatedAt: z.string(),
	reviewCadenceDays: z.number().int().positive(),
	reviewDueAt: z
		.string()
		.describe(
			"Derived: `activatedAt` + `reviewCadenceDays`. Not a stored column — the charter carries the cadence, not the due date.",
		),
});

/**
 * Purpose access is a real fork, not a nullable charter.
 *
 * `organizationPurpose.getActive` is guarded by `settings:manage`, while this
 * projection is guarded by the broader OS read pair. A member who legitimately
 * cannot read the charter must be told `restricted`, never handed a `null` that
 * reads as "your organization has no purpose".
 */
export const OsPurposeStatusSchema = z.object({
	access: z.enum(["granted", "restricted"]),
	charter: OsPurposeCharterStatusSchema.nullable().describe(
		"The active charter's status fields. Null with access `granted` means no charter has been authored; null with access `restricted` means it was not read at all.",
	),
});
export type OsPurposeStatus = z.infer<typeof OsPurposeStatusSchema>;

export const OsOperationalContextSchema = z.object({
	organization: OsContextOrganizationSchema,
	authority: OsCallerAuthoritySchema,
	purpose: OsPurposeStatusSchema,
	panelAccess: z
		.object({
			myCredits: z.boolean(),
			agentSessions: z.boolean(),
		})
		.optional(),
});

export const BrowserMcpAuthorizationSchema = z.object({
	policyVersion: z.literal(1),
	scopes: z.array(z.string()),
});

export const UserWelcomeStateSchema = z.object({ completed: z.boolean() });

const CoverPersonSchema = z.strictObject({
	userId: z.string(),
	name: z.string(),
	canAnswer: z
		.boolean()
		.describe("Only an owner or admin may answer for someone else."),
});

export const AwayCoverStateSchema = z.strictObject({
	away: z
		.strictObject({
			from: z.iso.datetime(),
			until: z.iso.datetime(),
			cover: CoverPersonSchema,
		})
		.nullable()
		.describe(
			"Your own saved away period. Null when none is saved or it has ended.",
		),
	covering: z
		.array(
			z.strictObject({
				userId: z.string(),
				name: z.string(),
				until: z.iso.datetime(),
				canAnswer: z.boolean(),
			}),
		)
		.describe("People you cover right now."),
	teammates: z.array(CoverPersonSchema),
});
export type AwayCoverState = z.infer<typeof AwayCoverStateSchema>;

export const SetAwayCoverInputSchema = z.strictObject({
	away: z
		.strictObject({
			from: z.iso.datetime().describe("When you are first away"),
			until: z.iso
				.datetime()
				.describe("When the cover ends, at most a year ahead"),
			coverUserId: z.string().min(1),
		})
		.nullable()
		.describe("null ends the cover now"),
});
