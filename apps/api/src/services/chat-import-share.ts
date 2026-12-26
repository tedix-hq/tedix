import {
	chatImportCandidate,
	jsonObject,
	readChatImportConversation,
} from "@tedix/api-contract/utils/chat-import";
import type { ChatImportProvider } from "@tedix/api-contract/schemas/chat-import";
import { defaultTreeAdapter, html, parse } from "parse5";

const MAX_SHARE_BYTES = 4 * 1024 * 1024;

function shareAddress(input: string) {
	const url = URL.parse(input.trim());
	const path =
		url &&
		/^\/share\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i.exec(
			url.pathname,
		);
	if (
		!url ||
		!path ||
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password ||
		!["chatgpt.com", "chat.openai.com", "claude.ai", "claude.com"].includes(
			url.hostname,
		)
	)
		throw new Error(
			"Enter a ChatGPT or Claude share link. A link to your private chat won’t work.",
		);
	const host = url.hostname;
	const provider: ChatImportProvider =
		host === "chatgpt.com" || host === "chat.openai.com" ? "chatgpt" : "claude";
	return {
		provider,
		// Never send browser cookies or follow a provider redirect.
		url: `https://${provider === "chatgpt" ? "chatgpt.com" : host}/share/${path[1]}`,
	};
}

function readJson(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return undefined;
	}
}

function findConversation(payload: unknown, provider: ChatImportProvider) {
	const pending = [payload];
	const seen = new Set<unknown>();
	while (pending.length) {
		const value = pending.pop();
		if (!value || typeof value !== "object" || seen.has(value)) continue;
		seen.add(value);
		const candidate = chatImportCandidate(value);
		if (candidate?.provider === provider) return candidate;
		for (const child of Object.values(value)) {
			if (child && typeof child === "object") pending.push(child);
		}
	}
}

/** Read only ChatGPT's conversation object from the router's indexed JSON pool. */
function chatGptSharePayload(pool: unknown[]) {
	const keyName = (key: string) =>
		/^_\d+$/.test(key) ? pool[Number(key.slice(1))] : key;
	const reference = (value: unknown) =>
		typeof value === "number" ? pool[value] : value;
	const decoded = new Map<object, unknown>();
	function decode(value: unknown, depth = 0): unknown {
		const entry = reference(value);
		if (!entry || typeof entry !== "object") return entry;
		if (depth > 48) return undefined;
		if (decoded.has(entry)) return decoded.get(entry);
		// Break references back to an ancestor instead of building a cyclic tree.
		decoded.set(entry, undefined);
		const result = Array.isArray(entry)
			? entry.map((value: unknown) => decode(value, depth + 1))
			: Object.fromEntries(
					Object.entries(entry).flatMap(([key, value]) => {
						const name = keyName(key);
						return typeof name === "string"
							? [[name, decode(value, depth + 1)]]
							: [];
					}),
				);
		decoded.set(entry, result);
		return result;
	}
	for (const entry of pool) {
		const object = jsonObject(entry);
		if (!object) continue;
		const fields = new Map(
			Object.entries(object).map(([key, value]) => [keyName(key), value]),
		);
		const linear = fields.get("linear_conversation");
		const mapping = fields.get("mapping");
		const current = fields.get("current_node");
		if (
			Array.isArray(reference(linear)) ||
			(jsonObject(reference(mapping)) && typeof reference(current) === "string")
		) {
			return {
				title: decode(fields.get("title")),
				linear_conversation: decode(linear),
				mapping: decode(mapping),
				current_node: decode(current),
			};
		}
	}
}

function shareConversation(page: string, provider: ChatImportProvider) {
	const json = findConversation(readJson(page), provider);
	if (json) return json;
	const pending = parse(page).childNodes.reverse();
	const routerChunks: string[] = [];
	for (let node = pending.pop(); node; node = pending.pop()) {
		if (!defaultTreeAdapter.isElementNode(node)) continue;
		if (node.tagName !== "script" || node.namespaceURI !== html.NS.HTML) {
			for (let i = node.childNodes.length - 1; i >= 0; i--) {
				pending.push(node.childNodes[i]!);
			}
			continue;
		}
		const script = node.childNodes
			.filter(defaultTreeAdapter.isTextNode)
			.map((child) => child.value)
			.join("");
		const payload = findConversation(readJson(script), provider);
		if (payload) return payload;
		if (provider !== "chatgpt") continue;
		for (const [, literal = ""] of script.matchAll(
			/streamController\.enqueue\(\s*("(?:[^"\\]|\\[\s\S])*")\s*\)/g,
		)) {
			const text = readJson(literal);
			if (typeof text === "string") routerChunks.push(text);
		}
	}
	const pool = readJson(routerChunks.join("").split("\n", 1)[0] ?? "");
	if (provider === "chatgpt" && Array.isArray(pool))
		return chatImportCandidate(chatGptSharePayload(pool));
}

export async function previewChatShare(input: string, fetchShare = fetch) {
	const { provider, url } = shareAddress(input);
	const inaccessible =
		"This share link couldn’t be opened. Check that it is public and still available, or choose a JSON export instead.";
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 8_000);
	let page: string;
	try {
		const response = await fetchShare(url, {
			// Workers rejects `redirect: "error"`; a redirect comes back as non-ok.
			redirect: "manual",
			cache: "no-store",
			signal: controller.signal,
		});
		if (!response.ok || !response.body) {
			await response.body?.cancel();
			throw new Error(inaccessible);
		}
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let bytes = 0;
		page = "";
		try {
			while (true) {
				const chunk = await reader.read();
				if (chunk.done) break;
				bytes += chunk.value.byteLength;
				if (bytes > MAX_SHARE_BYTES) {
					await reader.cancel();
					throw new Error(inaccessible);
				}
				page += decoder.decode(chunk.value, { stream: true });
			}
			page += decoder.decode();
		} finally {
			reader.releaseLock();
		}
	} catch {
		throw new Error(inaccessible);
	} finally {
		clearTimeout(timer);
	}
	const candidate = shareConversation(page, provider);
	if (!candidate)
		throw new Error(
			"This share page did not provide a readable conversation. Choose the conversations JSON file from the provider’s export instead.",
		);
	return readChatImportConversation(candidate);
}
