/**
 * Browser hostname, login-session and egress policy for a tedi's browser.
 */

import * as z from "zod";

export const BrowserHostnamePatternSchema = z
	.string()
	.trim()
	.toLowerCase()
	.min(1)
	.max(253)
	.refine(
		(value) =>
			value === "*" ||
			/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
				value,
			),
		"Expected an exact hostname, '*' or a leading wildcard such as *.example.com",
	);

export const BrowserHostnamePolicySchema = z.object({
	allowedHostnames: z.array(BrowserHostnamePatternSchema).max(100).default([]),
	deniedHostnames: z.array(BrowserHostnamePatternSchema).max(100).default([]),
	presets: z.array(z.literal("tedix-console-sign-in")).max(1).optional(),
});
export type BrowserHostnamePolicy = z.infer<typeof BrowserHostnamePolicySchema>;

export const TEDIX_CONSOLE_SIGN_IN_HOSTNAMES = [
	"tedix.os.tedix.dev",
	"*.os.tedix.dev",
	"os.tedix.dev",
	"auth.tedix.dev",
	"api.tedix.dev",
	"api.descope.com",
	"static.descope.com",
	"descopecdn.com",
	"static.descopecdn.com",
	"accounts.google.com",
	"ssl.gstatic.com",
	"www.gstatic.com",
	"fonts.googleapis.com",
	"fonts.gstatic.com",
	"challenges.cloudflare.com",
	"static.cloudflareinsights.com",
] as const;

export function browserAllowedHostnames(
	policy?: BrowserHostnamePolicy,
): string[] {
	return [
		...new Set([
			...(policy?.allowedHostnames ?? []),
			...(policy?.presets?.includes("tedix-console-sign-in")
				? TEDIX_CONSOLE_SIGN_IN_HOSTNAMES
				: []),
		]),
	];
}

export function canManageBrowserEgress(
	authType?: string | null,
	role?: string | null,
): boolean {
	return authType === "user" && (role === "owner" || role === "admin");
}

export const BrowserTakeoverStatusSchema = z.object({
	status: z.string(),
	sameSession: z.boolean(),
	personStartedBrowser: z.boolean().optional(),
	urlExpiresAt: z.string().optional(),
	targets: z
		.array(
			z.object({
				targetId: z.string(),
				url: z.url().refine((raw) => {
					const url = new URL(raw);
					return (
						url.protocol === "https:" &&
						url.hostname === "live.browser.run" &&
						!url.username &&
						!url.password
					);
				}),
			}),
		)
		.default([]),
});

/**
 * A sign-in a person completed in a tedi's browser through an approved Live
 * View takeover. Later turns reuse it until `expiresAt` or until it is ended.
 */
export const BrowserLoginSessionSchema = z.object({
	approvalRequestId: z.string(),
	tediId: z.string(),
	orgId: z.string(),
	/** The user who approved the takeover. */
	principal: z.string().nullable(),
	reason: z.string().nullable(),
	siteHosts: z.array(z.string()),
	approvedAt: z.string(),
	expiresAt: z.string(),
});
export type BrowserLoginSession = z.infer<typeof BrowserLoginSessionSchema>;

/** Browser Run's server-side `keep_alive` bounds for a tedi's persistent browser. */
export const BROWSER_SESSION_KEEP_ALIVE_MIN_MS = 60_000;
export const BROWSER_SESSION_KEEP_ALIVE_MAX_MS = 600_000;

/**
 * How a tedi's browser lives between turns. `dynamic` (the default) keeps a
 * session only when the model promotes it; `persistent` keeps one named
 * browser whose tabs, cookies and logins survive turns until it sits idle for
 * `keepAliveMs`.
 */
export const BrowserSessionPolicySchema = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("dynamic") }),
	z.object({
		mode: z.literal("persistent"),
		name: z
			.string()
			.regex(/^[a-z0-9][a-z0-9-]{0,47}$/)
			.default("default"),
		keepAliveMs: z
			.number()
			.int()
			.min(BROWSER_SESSION_KEEP_ALIVE_MIN_MS)
			.max(BROWSER_SESSION_KEEP_ALIVE_MAX_MS)
			.default(BROWSER_SESSION_KEEP_ALIVE_MAX_MS),
	}),
]);
export type BrowserSessionPolicy = z.infer<typeof BrowserSessionPolicySchema>;
