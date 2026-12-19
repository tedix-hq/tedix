/** The audio attachment shape (subset of the contract attachment). */
export interface AudioAttachment {
	content: string; // base64
	fileName: string;
	mimeType: string;
	type: "audio" | "file" | "image";
}

/** Hard cap on attachment payload — keeps a runaway upload from blowing the
 * Worker memory/CPU budget. Tedix OS sends the browser's native recording container
 * (webm/opus, ogg/opus, or mp4); the STT providers sniff the actual format. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MiB (matches OpenAI STT limit)

/**
 * Per-image byte cap for INLINING an image into the model turn. An image over
 * this size falls back to the filename note instead of bloating the context
 * window with megabytes of base64 (each base64 char is ~1 token to the model).
 * Tuned below typical vision-model per-image limits while protecting the turn
 * budget. R2-referenced images (URL content) are NOT inlined and bypass this.
 */
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB

/**
 * Max images attached to a single turn that we surface to the model as image
 * parts. Extra images beyond this cap fall back to the filename note so a turn
 * cannot smuggle an unbounded number of images past the context budget.
 */
export const MAX_TURN_IMAGES = 4;

/** Image mime types we hand to the (multimodal) model as image content parts.
 * Anything else — including image/* types outside this set — falls back to the
 * filename note rather than risk an unsupported-format model error. */
const SUPPORTED_IMAGE_MIME = new Set([
	"image/png",
	"image/jpeg",
	"image/jpg",
	"image/webp",
	"image/gif",
]);

/**
 * A model-facing image content part resolved from an attachment. Provider-
 * agnostic on purpose: callers map it to the AI SDK `{type:"image"}` part OR
 * the raw Azure `{type:"image_url"}` part. `kind:"url"` means the image is
 * already stored/hosted (R2 reference or data URL) and should be passed by
 * reference; `kind:"base64"` carries the raw base64 to inline.
 */
export interface TurnImagePart {
	kind: "base64" | "url";
	/** Raw base64 (no `data:` prefix) for `kind:"base64"`, or the URL string. */
	data: string;
	mediaType: string;
	fileName: string;
}

/** Normalize a mime type: lowercase, strip any `;charset=...` parameter. */
function normalizeMime(mimeType: string): string {
	return ((mimeType || "").toLowerCase().split(";")[0] ?? "").trim();
}

/** True when an attachment content string is already a hosted/data URL
 * reference (preferred over inlining — protects the context window). */
function isUrlReference(content: string): boolean {
	return (
		content.startsWith("https://") ||
		content.startsWith("http://") ||
		content.startsWith("data:")
	);
}

/**
 * Decoded byte length of a base64 string without materializing the bytes.
 * Accounts for `=` padding. Used to enforce {@link MAX_INLINE_IMAGE_BYTES}
 * cheaply before we decide to inline.
 */
function base64ByteLength(b64: string): number {
	const len = b64.length;
	if (len === 0) return 0;
	let padding = 0;
	if (b64.endsWith("==")) padding = 2;
	else if (b64.endsWith("=")) padding = 1;
	return Math.floor((len * 3) / 4) - padding;
}

export interface ResolveTurnImagesResult {
	/** Images eligible to send to the model, capped at {@link MAX_TURN_IMAGES}. */
	images: TurnImagePart[];
	/** Attachments that did NOT become image parts (non-image, oversized,
	 * unsupported mime, malformed, or over the count cap) and must still be
	 * surfaced via the filename note so they are never silently dropped. */
	fellBack: AudioAttachment[];
}

/**
 * FAIL-SOFT image resolution for a chat turn. Pure + synchronous so it is
 * trivially unit-testable. Audio attachments are ignored here (the STT path
 * owns them). For every non-audio attachment:
 *   - non-image mime  → fall back (filename note)
 *   - image/* outside {@link SUPPORTED_IMAGE_MIME} → fall back
 *   - already a URL/data reference → emit a `url` image part (no size check)
 *   - base64 over {@link MAX_INLINE_IMAGE_BYTES} → fall back
 *   - empty/malformed content → fall back
 * and any image beyond {@link MAX_TURN_IMAGES} falls back. Callers that cannot
 * present images to the model (no vision capability) should NOT call this and
 * keep the existing note behavior.
 */
export function resolveTurnImageParts(
	attachments: AudioAttachment[],
): ResolveTurnImagesResult {
	const images: TurnImagePart[] = [];
	const fellBack: AudioAttachment[] = [];
	for (const attachment of attachments) {
		if (attachment.type === "audio") continue;
		const mime = normalizeMime(attachment.mimeType);
		const content = attachment.content ?? "";
		const isImageType =
			attachment.type === "image" || mime.startsWith("image/");
		if (!isImageType || !SUPPORTED_IMAGE_MIME.has(mime) || !content) {
			fellBack.push(attachment);
			continue;
		}
		if (images.length >= MAX_TURN_IMAGES) {
			fellBack.push(attachment);
			continue;
		}
		if (isUrlReference(content)) {
			// Already stored/hosted — reference it, do not inline (context budget).
			images.push({
				kind: "url",
				data: content,
				mediaType: mime,
				fileName: attachment.fileName,
			});
			continue;
		}
		if (base64ByteLength(content) > MAX_INLINE_IMAGE_BYTES) {
			fellBack.push(attachment);
			continue;
		}
		images.push({
			kind: "base64",
			data: content,
			mediaType: mime,
			fileName: attachment.fileName,
		});
	}
	return { images, fellBack };
}

/** Audio mime types we recognise. Tedix OS sends the browser-native recording
 * container (webm/opus, ogg/opus, mp4) and plain audio uploads ride the same
 * path; the STT providers sniff the actual format. */
const SUPPORTED_AUDIO_MIME = new Set([
	"audio/wav",
	"audio/wave",
	"audio/x-wav",
	"audio/webm",
	"audio/ogg",
	"audio/mpeg",
	"audio/mp3",
	"audio/mp4",
	"audio/m4a",
	"audio/x-m4a",
	"audio/flac",
]);

export class SttError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SttError";
	}
}

/** Decode base64 (with or without a `data:` URL prefix) to bytes. */
export function decodeBase64Audio(content: string): Uint8Array {
	const comma = content.indexOf(",");
	const raw =
		content.startsWith("data:") && comma !== -1
			? content.slice(comma + 1)
			: content;
	const bin = atob(raw);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return bytes;
}

/** Encode bytes without spreading a potentially multi-megabyte recording. */
export function encodeBase64Audio(bytes: Uint8Array): string {
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + chunkSize),
		);
	}
	return btoa(binary);
}

/** Validate that an attachment is audio we can transcribe, and within size. */
export function validateAudioAttachment(
	attachment: AudioAttachment,
): Uint8Array {
	if (attachment.type !== "audio") {
		throw new SttError(`attachment is not audio (type=${attachment.type})`);
	}
	const mime = normalizeMime(attachment.mimeType);
	if (mime && !SUPPORTED_AUDIO_MIME.has(mime)) {
		// Don't hard-fail on an unknown but audio/* mime — providers may still
		// sniff it. Only reject obviously non-audio types.
		if (!mime.startsWith("audio/")) {
			throw new SttError(`unsupported audio mime type: ${mime}`);
		}
	}
	let bytes: Uint8Array;
	try {
		bytes = decodeBase64Audio(attachment.content);
	} catch {
		throw new SttError("attachment content is not valid base64");
	}
	if (bytes.length === 0) {
		throw new SttError("attachment audio is empty");
	}
	if (bytes.length > MAX_AUDIO_BYTES) {
		throw new SttError(
			`audio too large (${bytes.length} bytes > ${MAX_AUDIO_BYTES})`,
		);
	}
	return bytes;
}
