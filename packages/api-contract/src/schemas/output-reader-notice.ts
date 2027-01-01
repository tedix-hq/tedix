import * as z from "zod";

export const OutputReaderNoticeSchema = z.strictObject({
	passage: z
		.string()
		.trim()
		.min(1)
		.max(400)
		.refine((passage) =>
			[...passage].every((character) => character.charCodeAt(0) >= 32),
		),
	effectiveDate: z.iso.date(),
	removed: z.literal(true).optional(),
});

const prefix = "Reader publication: ";

/** Store the notice with the revision so a retried projection cannot resend it. */
export function encodeOutputReaderNotice(
	notice: z.infer<typeof OutputReaderNoticeSchema>,
): string {
	return `${prefix}${JSON.stringify(notice)}`;
}

export function readOutputReaderNotice(note: string | null | undefined) {
	if (!note?.startsWith(prefix)) return undefined;
	try {
		return OutputReaderNoticeSchema.safeParse(
			JSON.parse(note.slice(prefix.length)),
		).data;
	} catch {
		return undefined;
	}
}
