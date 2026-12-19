import * as z from "zod";
import {
	EmbeddedTediSelectionPolicySchema,
	EmbeddedTurnQuotaPolicySchema,
} from "./embedded-widget-access";
import { PortableWebMcpProfileSchema } from "./portable-webmcp";

export const TediWidgetExperienceSchema = z.object({
	tediSelection: EmbeddedTediSelectionPolicySchema.optional().describe(
		"Absent until an administrator configures OS quick chat workers; no name-based routing fallback is applied.",
	),
	defaultModelRef: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe(
			"Canonical `provider/model-id` the OS quick chat routes at when the user picks nothing. Absent means inherit the tedi's own resolved chat model. Advisory: the session mint drops a ref the model catalog denies for that tedi, so this can never widen what a session may spend.",
		),
	version: z.literal(1),
	turnQuota: EmbeddedTurnQuotaPolicySchema.optional().describe(
		"Per-visitor and per-origin embedded turn ceilings per hour. Absent fields use the runtime platform defaults.",
	),
	analyticsEnabled: z
		.boolean()
		.optional()
		.describe(
			"Explicit provider consent to send content-free widget lifecycle and reliability events; absence is disabled.",
		),
	locale: z
		.string()
		.regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
		.optional()
		.describe(
			"Optional for configurations published before locale support; absence resolves to the neutral English provider default.",
		),
	title: z.string().trim().min(1).max(80),
	subtitle: z.string().trim().min(1).max(160),
	product: z.string().trim().min(1).max(100),
	assistantLogoUrl: z
		.url()
		.optional()
		.describe("Optional assistant logo override."),
	assistantLogoUrlDark: z
		.url()
		.optional()
		.describe("Optional dark-theme assistant logo override."),
	launcherIconUrl: z
		.url()
		.optional()
		.describe("Optional launcher icon override."),
	launcherIconUrlDark: z
		.url()
		.optional()
		.describe("Optional dark-theme launcher icon override."),
	accentColor: z
		.string()
		.regex(/^#[0-9a-fA-F]{6}$/)
		.optional()
		.describe(
			"Optional light-theme accent; absence uses the provider default.",
		),
	accentColorDark: z
		.string()
		.regex(/^#[0-9a-fA-F]{6}$/)
		.optional()
		.describe("Optional dark-theme accent; absence uses the light accent."),
	themeMode: z
		.enum(["host", "system", "light", "dark"])
		.optional()
		.describe(
			"Optional theme authority; absence preserves the host-driven default.",
		),
	launcherPosition: z
		.enum(["bottom-left", "bottom-right"])
		.optional()
		.describe(
			"Optional launcher edge; absence preserves bottom-right placement.",
		),
	horizontalOffset: z
		.number()
		.int()
		.min(8)
		.max(120)
		.optional()
		.describe("Optional horizontal launcher offset in pixels."),
	bottomOffset: z
		.number()
		.int()
		.min(8)
		.max(120)
		.optional()
		.describe("Optional bottom launcher offset in pixels."),
	zIndex: z
		.number()
		.int()
		.min(1)
		.max(2147483647)
		.optional()
		.describe("Optional widget stacking order."),
	launcherMode: z
		.enum(["default", "hidden", "host"])
		.optional()
		.describe(
			"Optional launcher ownership mode; host delegates opening to the embedding page.",
		),
	startMode: z
		.enum(["home", "conversation"])
		.optional()
		.describe(
			"Optional initial surface; conversation bypasses the widget home.",
		),
	homeModules: z
		.array(z.enum(["welcome", "attention", "recent"]))
		.max(3)
		.optional()
		.describe(
			"Optional ordered widget-home modules; absence preserves the standard home.",
		),
	translations: z
		.record(
			z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/),
			z
				.object({
					title: z
						.string()
						.trim()
						.min(1)
						.max(80)
						.optional()
						.describe("Optional localized assistant title."),
					subtitle: z
						.string()
						.trim()
						.min(1)
						.max(160)
						.optional()
						.describe("Optional localized assistant subtitle."),
					welcomeHeading: z
						.string()
						.trim()
						.min(1)
						.max(160)
						.optional()
						.describe("Optional localized home heading."),
					welcomeBody: z
						.string()
						.trim()
						.min(1)
						.max(320)
						.optional()
						.describe("Optional localized home description."),
					conversationStarters: z
						.array(z.string().trim().min(1).max(240))
						.max(6)
						.optional()
						.describe("Optional localized conversation starters."),
				})
				.catchall(
					z
						.string()
						.trim()
						.min(1)
						.max(400)
						.describe(
							"Optional override for one widget copy key in this locale.",
						),
				),
		)
		.optional()
		.describe(
			"Optional locale-keyed copy overrides with exact-then-base fallback.",
		),
	conversationStarters: z.array(z.string().trim().min(1).max(240)).max(6),
	webMcpProfile: PortableWebMcpProfileSchema.optional().describe(
		"Organization-managed portable route tools projected by signed embedded widget sessions; execution authority remains host- or installation-bound.",
	),
});
