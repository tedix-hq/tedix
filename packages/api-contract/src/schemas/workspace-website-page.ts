import { z } from "zod";
import { JsonValueSchema } from "./common";

const site = z.strictObject({ siteId: z.uuid() });
// Use the entry id returned by the CMS, never a caller-supplied REST path.
const page = site.extend({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/) });
const revision = page.extend({ _rev: z.string().min(1) });

export const WorkspacePageRequestSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("sites.pages"),
		input: site.extend({
			limit: z.number().int().min(1).max(100).optional(),
			cursor: z.string().optional(),
		}),
	}),
	z.strictObject({ action: z.literal("sites.pageDraft"), input: page }),
	z.strictObject({
		action: z.literal("sites.editPageDraft"),
		input: revision.extend({ data: z.record(z.string(), JsonValueSchema) }),
	}),
	z.strictObject({
		action: z.literal("sites.previewPageDraft"),
		input: page.extend({
			path: z
				.string()
				.max(256)
				.regex(/^\/(?!\/)[^\\?#{}\s]*$/)
				.optional(),
		}),
	}),
	z.strictObject({ action: z.literal("sites.publishPage"), input: revision }),
]);
