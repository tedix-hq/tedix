import type { SessionMessage, SessionMessagePart } from "agents/sessions";
import { base64Bytes } from "./base64-bytes";

/** URL/private image contribution retained as an app-owned native context token.
 * The governed SDK bridge expands it without Worker network fetches. Pi's image
 * base64 field never carries a URL. Descriptors survive future turns/eviction. */
export class PiImageBridge {
	constructor(
		private readonly storage: Pick<DurableObjectStorage, "get" | "put">,
		private readonly bucket: Pick<R2Bucket, "get">,
		private readonly owner: () => { tediId: string; orgId: string },
	) {}
	private ownership(): { tediId: string; orgId: string } {
		const owner = this.owner();
		if (!owner.tediId || !owner.orgId)
			throw new Error("Pi image projection has no authenticated owner");
		return owner;
	}
	async project(
		message: string | SessionMessage,
	): Promise<string | SessionMessage> {
		if (typeof message === "string") {
			if (message.includes("[tedix-image:"))
				throw new Error("Reserved native image token in caller input");
			return message;
		}
		const parts: SessionMessagePart[] = [];
		for (let index = 0; index < message.parts.length; index++) {
			const part = message.parts[index]!;
			if (part.type === "text" && part.text?.includes("[tedix-image:"))
				throw new Error("Reserved native image token in caller input");
			if (part.type !== "file" || !part.url || part.url.startsWith("data:")) {
				parts.push(part);
				continue;
			}
			if (message.role !== "user" || !part.mediaType?.startsWith("image/"))
				throw new Error("Unsupported native URL media contribution");
			const owner = this.ownership();
			const parsed = new URL(part.url);
			if (
				!["https:", "http:", "tedix-r2:"].includes(parsed.protocol) ||
				part.url.length > 8192 ||
				parsed.username ||
				parsed.password
			)
				throw new Error("Invalid native image URL");
			const descriptor = {
				...owner,
				// Hashed into the token: stays false so stored tokens keep matching.
				legacy: false,
				messageId: message.id,
				partIndex: index,
				url: part.url,
				mediaType: part.mediaType,
				filename: part.filename ?? "",
			};
			const digest = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(JSON.stringify(descriptor)),
			);
			const token = Array.from(new Uint8Array(digest), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join("");
			const key = `pi-image-projection:v1:${token}`;
			const existing = await this.storage.get<typeof descriptor>(key);
			if (existing && JSON.stringify(existing) !== JSON.stringify(descriptor))
				throw new Error("Native image descriptor conflict");
			if (!existing) await this.storage.put(key, descriptor);
			parts.push({ type: "text", text: `[tedix-image:${token}]` });
		}
		return { ...message, parts };
	}
	async expand(
		prompt: import("@ai-sdk/provider").LanguageModelV2Prompt,
		currentImageUrls?: readonly string[],
	): Promise<void> {
		const current = new Set(currentImageUrls ?? []);
		const latestUser = prompt.findLastIndex(
			(message) => message.role === "user",
		);
		for (const [messageIndex, message] of prompt.entries()) {
			if (message.role !== "user") continue;
			for (let index = 0; index < message.content.length; index++) {
				const part = message.content[index];
				if (part?.type !== "text") continue;
				const match = /^\[tedix-image:([a-f0-9]{64})\]$/.exec(part.text);
				if (!match) continue;
				const descriptor = await this.storage.get<{
					tediId: string;
					orgId: string;
					messageId: string;
					partIndex: number;
					url: string;
					mediaType: string;
					filename: string;
					legacy?: boolean;
				}>(`pi-image-projection:v1:${match[1]}`);
				const owner = this.ownership();
				if (
					!descriptor ||
					descriptor.tediId !== owner.tediId ||
					descriptor.orgId !== owner.orgId
				)
					throw new Error("Native image descriptor ownership mismatch");
				const url = new URL(descriptor.url);
				// Native workflow attachments are scoped to the current admitted turn.
				// Images imported from Think history (stored before Pi) keep their original model media semantics.
				if (
					currentImageUrls !== undefined &&
					url.protocol === "tedix-r2:" &&
					descriptor.legacy !== true
				) {
					const name = descriptor.filename || "image";
					if (!current.has(descriptor.url)) {
						message.content[index] = {
							type: "text",
							text: `[image from an earlier turn: ${name}; not attached to this turn]`,
						};
						continue;
					}
					if (messageIndex !== latestUser) {
						message.content[index] = {
							type: "text",
							text: `[same attached image: ${name}]`,
						};
						continue;
					}
				}
				let data: Uint8Array | URL = url;
				if (url.protocol === "tedix-r2:") {
					if (url.hostname !== "workflow-image")
						throw new Error("Unknown private image capability");
					const key = decodeURIComponent(url.pathname.slice(1));
					const sha256 = url.searchParams.get("sha256");
					const prefix = `__runtime/workflow-images/${encodeURIComponent(owner.tediId)}/`;
					if (
						!key.startsWith(prefix) ||
						!sha256 ||
						!/^[a-f0-9]{64}$/.test(sha256)
					)
						throw new Error(
							"workflow_image_invalid: Foreign private image capability",
						);
					const suffix = key.slice(prefix.length),
						slash = suffix.indexOf("/");
					if (slash < 1 || suffix.slice(slash + 1) !== `${sha256}.json`)
						throw new Error("Malformed private image capability");
					const runId = decodeURIComponent(suffix.slice(0, slash));
					if (encodeURIComponent(runId) !== suffix.slice(0, slash))
						throw new Error("Noncanonical private image owner");
					const object = await this.bucket.get(key);
					if (
						!object ||
						object.size > Math.ceil((5 * 1024 * 1024) / 3) * 4 + 2048
					)
						throw new Error(
							"workflow_image_missing: Private image missing or oversized",
						);
					const body = await object.text();
					const actual = Array.from(
						new Uint8Array(
							await crypto.subtle.digest(
								"SHA-256",
								new TextEncoder().encode(body),
							),
						),
						(byte) => byte.toString(16).padStart(2, "0"),
					).join("");
					if (actual !== sha256)
						throw new Error("Private image integrity mismatch");
					const image = JSON.parse(body) as {
						kind: string;
						data: string;
						mediaType: string;
						fileName: string;
					};
					if (
						image.mediaType !== descriptor.mediaType ||
						typeof image.fileName !== "string" ||
						image.fileName.length > 512 ||
						typeof image.data !== "string" ||
						![
							"image/png",
							"image/jpeg",
							"image/jpg",
							"image/webp",
							"image/gif",
						].includes(image.mediaType)
					)
						throw new Error("Private image metadata mismatch");
					if (descriptor.filename && descriptor.filename !== image.fileName)
						throw new Error("Private image filename mismatch");
					if (image.kind === "base64") {
						if (
							!image.data ||
							image.data.length % 4 ||
							!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) ||
							image.data.length > Math.ceil((5 * 1024 * 1024) / 3) * 4
						)
							throw new Error("Invalid private image bytes");
						data = base64Bytes(image.data);
						if (data.byteLength > 5 * 1024 * 1024)
							throw new Error("Private image exceeds byte allowance");
					} else if (image.kind === "url") {
						data = new URL(image.data);
						if (
							!["https:", "http:"].includes(data.protocol) ||
							image.data.length > 8192 ||
							data.username ||
							data.password
						)
							throw new Error("Invalid private image URL payload");
					} else throw new Error("Invalid private image encoding");
				} else if (
					!["https:", "http:"].includes(url.protocol) ||
					url.username ||
					url.password
				)
					throw new Error("Invalid projected image URL");
				message.content[index] = {
					type: "file",
					mediaType: descriptor.mediaType,
					data,
				};
			}
		}
	}
}
