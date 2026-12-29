import * as z from "zod";
import { type ModelCatalogEntry, ModelRefSchema } from "./model-catalog";

export const CHAT_MODEL_DISPLAY_NAME_LIMIT = 80;
export const CHAT_MODEL_NOTE_LIMIT = 160;

const singleLine = (limit: number) =>
	z
		.string()
		.trim()
		.min(1)
		.max(limit)
		.regex(/^[^\r\n\u2028\u2029]+$/, {
			message: "Use a single line",
		});

export const ChatModelPresentationSchema = z.strictObject({
	displayName: singleLine(CHAT_MODEL_DISPLAY_NAME_LIMIT).optional(),
	note: singleLine(CHAT_MODEL_NOTE_LIMIT).optional(),
});

/**
 * What one organization chooses about the chat models the platform catalog
 * lists: which to hide, in what order to show the rest, and which one a new
 * chat starts on. Stored in the organization's metadata next to its model
 * fallback policy.
 *
 * Hiding only stops a model being offered for a NEW choice. A tedi already
 * pinned to a hidden model keeps working, the same rule as a superseded model.
 */
export const OrganizationChatModelPreferencesSchema = z
	.strictObject({
		hiddenRefs: z.array(ModelRefSchema).max(200),
		order: z.array(ModelRefSchema).max(200),
		defaultRef: ModelRefSchema.nullable().optional(),
		defaultOwnRef: ModelRefSchema.optional().describe(
			"Equal to `defaultRef` when that was chosen on the organization's own key or gateway: new chats then run there or stop, and never use Tedix credits.",
		),
		presentationByRef: z
			.record(ModelRefSchema, ChatModelPresentationSchema)
			.optional(),
	})
	.superRefine((prefs, ctx) => {
		if (new Set(prefs.hiddenRefs).size !== prefs.hiddenRefs.length)
			ctx.addIssue({
				code: "custom",
				message: "A model can be hidden only once",
				path: ["hiddenRefs"],
			});
		if (new Set(prefs.order).size !== prefs.order.length)
			ctx.addIssue({
				code: "custom",
				message: "A model can appear in the order only once",
				path: ["order"],
			});
		if (prefs.defaultRef && prefs.hiddenRefs.includes(prefs.defaultRef))
			ctx.addIssue({
				code: "custom",
				message: "The default chat model cannot be hidden",
				path: ["defaultRef"],
			});
	});
export type OrganizationChatModelPreferences = z.infer<
	typeof OrganizationChatModelPreferencesSchema
>;

/**
 * The platform catalog as this organization offers it: ordered refs first in
 * the organization's order, the rest after in the platform's order, and hidden
 * refs marked hidden. Refs the catalog no longer lists are ignored.
 */
export function applyChatModelPreferences(
	entries: readonly ModelCatalogEntry[],
	prefs: OrganizationChatModelPreferences | null | undefined,
): ModelCatalogEntry[] {
	if (!prefs) return [...entries];
	const hidden = new Set(prefs.hiddenRefs);
	const rank = new Map(prefs.order.map((ref, index) => [ref, index]));
	return entries
		.map((entry, index) => ({ entry, index }))
		.sort((a, b) => {
			const ra = rank.get(a.entry.ref);
			const rb = rank.get(b.entry.ref);
			if (ra !== undefined && rb !== undefined) return ra - rb;
			if (ra !== undefined) return -1;
			if (rb !== undefined) return 1;
			return a.index - b.index;
		})
		.map(({ entry }) =>
			hidden.has(entry.ref) ? { ...entry, hidden: true } : entry,
		);
}

/**
 * The organization's default chat model, when it was chosen on its own
 * provider. New chats then run there or stop; they never use Tedix credits.
 */
export function ownChatDefaultRef(
	prefs:
		| Pick<OrganizationChatModelPreferences, "defaultRef" | "defaultOwnRef">
		| null
		| undefined,
): string | null {
	const ref = prefs?.defaultRef;
	return ref && (ref === prefs.defaultOwnRef || ref.startsWith("gateway/"))
		? ref
		: null;
}

/** The preferences with another default chat model; null is Tedix's default. */
export function withChatDefault(
	prefs: OrganizationChatModelPreferences | null | undefined,
	model: Pick<ModelCatalogEntry, "ref" | "payer"> | null,
): OrganizationChatModelPreferences {
	const { defaultOwnRef: _, ...rest } = prefs ?? { hiddenRefs: [], order: [] };
	return {
		...rest,
		defaultRef: model?.ref ?? null,
		...(model?.payer === "tenant" ? { defaultOwnRef: model.ref } : {}),
	};
}

/** The organization's default chat model, when set and still offered; else the platform's. */
export function chatDefaultModelRef(
	offeredRefs: ReadonlySet<string>,
	platformRef: string | null | undefined,
	prefs: OrganizationChatModelPreferences | null | undefined,
): string | null {
	if (prefs?.defaultRef && offeredRefs.has(prefs.defaultRef))
		return prefs.defaultRef;
	return platformRef && offeredRefs.has(platformRef) ? platformRef : null;
}
