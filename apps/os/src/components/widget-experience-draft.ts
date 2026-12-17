import { OrganizationMetadataSchema } from "@tedix/api-contract/schemas/organization-metadata";
import { type TediWidgetConfig } from "@/lib/tedi-widget-config";

export const schema = OrganizationMetadataSchema.shape.tediWidget.unwrap();
export const same = (a: unknown, b: unknown) =>
	JSON.stringify(a) === JSON.stringify(b);

/** Merge only edited fields into a fresh read. This is conflict detection, not CAS. */
export function mergeExperienceDraft(
	base: TediWidgetConfig,
	draft: TediWidgetConfig,
	latest: TediWidgetConfig,
): TediWidgetConfig {
	function merge(before: unknown, after: unknown, current: unknown): unknown {
		if (same(before, after)) return current;
		const record = (value: unknown): value is Record<string, unknown> =>
			!!value && typeof value === "object" && !Array.isArray(value);
		if (
			(before === undefined || record(before)) &&
			record(after) &&
			(current === undefined || record(current))
		) {
			const previous = record(before) ? before : {};
			const result = { ...current };
			for (const key of new Set([
				...Object.keys(previous),
				...Object.keys(after),
			])) {
				const next = merge(previous[key], after[key], current?.[key]);
				if (next === undefined) delete result[key];
				else result[key] = next;
			}
			return result;
		}
		if (!same(current, before) && !same(current, after))
			throw new Error(
				"These settings changed while you were editing. Discard your draft to load the latest version, then try again.",
			);
		return after;
	}
	return schema.parse(merge(base, draft, latest));
}

export function localized(config: TediWidgetConfig) {
	const locale = (config.locale ?? "en-US").toLowerCase();
	const entries = Object.entries(config.translations ?? {});
	const match =
		entries.find(([key]) => key.toLowerCase() === locale) ??
		entries.find(
			([key]) => key.toLowerCase().split("-")[0] === locale.split("-")[0],
		);
	return {
		key: match?.[0] ?? config.locale ?? "en-US",
		copy: match?.[1] ?? {},
	};
}
export function starterText(config: TediWidgetConfig) {
	return (
		localized(config).copy.conversationStarters ?? config.conversationStarters
	).join("\n");
}
export function withStarters(
	config: TediWidgetConfig,
	text: string,
): TediWidgetConfig {
	const questions = text
		.split("\n")
		.map((value) => value.trim())
		.filter(Boolean);
	const { key, copy } = localized(config);
	if (copy.conversationStarters)
		return {
			...config,
			translations: {
				...config.translations,
				[key]: { ...copy, conversationStarters: questions },
			},
		} as TediWidgetConfig;
	return { ...config, conversationStarters: questions };
}

export function draftIssueMessage(issue: {
	path: PropertyKey[];
	message: string;
}): string {
	const key = String(issue.path.at(-1) ?? "");
	if (key === "accentColor" || key === "accentColorDark")
		return `${key === "accentColor" ? "Brand color" : "Dark brand color"}: enter a six-digit hex color such as #1594c7.`;
	if (issue.path.includes("conversationStarters"))
		return "Suggested questions: use up to 6 questions, each no longer than 240 characters.";
	const labels: Record<string, string> = {
		title: "Assistant name",
		subtitle: "Text below the assistant’s name",
		product: "Product name",
		welcomeHeading: "Welcome heading",
		welcomeBody: "Welcome message",
		locale: "Default language",
		assistantLogoUrl: "Assistant logo URL",
		assistantLogoUrlDark: "Dark assistant logo URL",
		launcherIconUrl: "Chat button image URL",
		launcherIconUrlDark: "Dark chat button image URL",
		horizontalOffset: "Distance from side",
		bottomOffset: "Distance from bottom",
		zIndex: "Stacking order",
		visitorTurnsPerHour: "Turns per visitor per hour",
		originTurnsPerHour: "Turns per website per hour",
	};
	if (key === "visitorTurnsPerHour")
		return `${labels[key]}: enter a whole number from 1 to 10,000, or leave this field empty for the default.`;
	if (key === "originTurnsPerHour")
		return `${labels[key]}: enter a whole number from 1 to 100,000, or leave this field empty for the default.`;
	if (key.includes("Url"))
		return `${labels[key]}: enter a valid URL or leave this field empty.`;
	if (key === "horizontalOffset" || key === "bottomOffset")
		return `${labels[key]}: enter a whole number from 8 to 120 pixels.`;
	if (key === "zIndex")
		return "Stacking order: enter a whole number from 1 to 2147483647.";
	const lengths: Record<string, number> = {
		title: 80,
		subtitle: 160,
		product: 100,
		welcomeHeading: 160,
		welcomeBody: 320,
	};
	if (lengths[key])
		return `${labels[key]}: enter text up to ${lengths[key]} characters.`;
	return `${labels[key] ?? "Widget settings"}: ${issue.message}`;
}

/**
 * Platform ceilings applied when the organization sets none. Mirrors
 * `EMBEDDED_TURN_QUOTA_DEFAULTS` in the runtime (`apps/tedi-runtime`), which
 * the OS cannot import; the runtime's own test pins the same numbers.
 */
export const EMBEDDED_TURN_QUOTA_DEFAULTS = {
	visitorTurnsPerHour: 60,
	originTurnsPerHour: 600,
} as const;

export type TurnQuota = NonNullable<TediWidgetConfig["turnQuota"]>;

/** A number input shows a draft value; an unset or invalid draft shows empty. */
export function quotaFieldValue(value: number | undefined): string {
	return value === undefined || Number.isNaN(value) ? "" : String(value);
}

/**
 * Empty clears the field so the platform default applies; a cleared quota
 * drops the whole key. A non-numeric or fractional entry is kept as a failing
 * draft (NaN or the decimal) so the schema blocks publishing with a message.
 */
export function withQuotaField(
	quota: TurnQuota | undefined,
	key: keyof TurnQuota,
	raw: string,
): TurnQuota | undefined {
	const next: TurnQuota = { ...quota };
	if (raw.trim() === "") delete next[key];
	else next[key] = Number(raw);
	return Object.keys(next).length === 0 ? undefined : next;
}
