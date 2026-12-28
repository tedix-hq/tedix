import type {
	ParsedEmailAttachment,
	ParsedInboundEmail,
} from "./email-ingress-mime";

interface InboundEmailObjects {
	rawR2Key?: string;
	htmlR2Key?: string;
	attachments: ParsedEmailAttachment[];
}

function trimHyphens(value: string): string {
	let start = 0;
	let end = value.length;
	while (start < end && value[start] === "-") start += 1;
	while (end > start && value[end - 1] === "-") end -= 1;
	return value.slice(start, end);
}

function safeObjectSegment(value: string): string {
	return (
		trimHyphens(
			value
				.trim()
				.toLowerCase()
				.replace(/[^a-z0-9._-]+/g, "-"),
		).slice(0, 100) || "item"
	);
}

export async function storeInboundEmailObjects(
	bucket: R2Bucket | undefined,
	input: {
		slug: string;
		parsed: ParsedInboundEmail;
		rawBytes: Uint8Array;
		/** A retry of the same delivery writes over the same objects. */
		deliveryKey: string;
	},
): Promise<InboundEmailObjects> {
	if (!bucket) {
		console.warn("[Email] TEDI_STORAGE binding missing; storing metadata only");
		return { attachments: input.parsed.attachments };
	}

	const prefix = [
		"email",
		safeObjectSegment(input.slug),
		input.deliveryKey,
	].join("/");
	const rawR2Key = `${prefix}/raw.eml`;
	const htmlR2Key = input.parsed.html ? `${prefix}/body.html` : undefined;
	const [, , attachments] = await Promise.all([
		bucket.put(rawR2Key, input.rawBytes, {
			httpMetadata: { contentType: "message/rfc822" },
		}),
		htmlR2Key && input.parsed.html
			? bucket.put(htmlR2Key, input.parsed.html, {
					httpMetadata: { contentType: "text/html; charset=utf-8" },
				})
			: undefined,
		Promise.all(
			input.parsed.attachmentParts.map(
				async (attachment, index): Promise<ParsedEmailAttachment> => {
					const filename = attachment.filename
						? safeObjectSegment(attachment.filename)
						: `attachment-${index + 1}`;
					const r2Key = `${prefix}/attachments/${String(index + 1).padStart(3, "0")}-${filename}`;
					await bucket.put(r2Key, attachment.bytes, {
						httpMetadata: {
							contentType: attachment.contentType ?? "application/octet-stream",
						},
					});
					return {
						filename: attachment.filename,
						contentType: attachment.contentType,
						size: attachment.bytes.byteLength,
						contentId: attachment.contentId,
						disposition: attachment.disposition,
						r2Key,
					};
				},
			),
		),
	]);

	return { rawR2Key, htmlR2Key, attachments };
}

export async function deleteInboundEmailObjects(
	bucket: R2Bucket | undefined,
	objects: InboundEmailObjects,
): Promise<void> {
	if (!bucket) return;
	const keys = [
		objects.rawR2Key,
		objects.htmlR2Key,
		...objects.attachments.map((attachment) => attachment.r2Key),
	].filter((key): key is string => Boolean(key));
	if (keys.length === 0) return;
	await bucket.delete(keys);
}
