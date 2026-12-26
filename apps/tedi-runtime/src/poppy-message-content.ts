import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { CompanyAgentMessageContent } from "@tedix/api-contract/schemas/organization-discovery";
import type { PoppyMessageExtension } from "@tedix/api-contract/schemas/personal-agent-conversation";

type Message = Record<string, JsonValue>;
type Attached = {
	disclosures?: { items: Array<{ text: string }> };
	links?: { items: Array<{ url: string; title?: string }> };
};

/** How the Company Agent names an approved notice or page in its answer. */
const MARKER = /[ \t]*\[\[(notice|link):([a-z0-9-]{1,64})\]\]/g;

/** Tell the agent which public notices and pages it may attach. */
export function messageContentInstructions(
	content: CompanyAgentMessageContent | undefined,
): string {
	const notices = Object.entries(content?.disclosures ?? {}).filter(
		([, notice]) => !notice.always,
	);
	const links = Object.entries(content?.links ?? {});
	if (!notices.length && !links.length) return "";
	return [
		"\n\nAttach only what applies to your answer, by writing its marker at the end. Never write a page's address or repeat a notice yourself.",
		...notices.map(([key, { text }]) => `[[notice:${key}]] Notice: ${text}`),
		...links.map(([key, { title }]) => `[[link:${key}]] Page: ${title}`),
	].join("\n");
}

/** Take the markers out of an answer and attach what the organization approved. */
export function attachMessageContent(
	answer: string,
	content: CompanyAgentMessageContent | undefined,
): { text: string; extensions?: Attached } {
	if (!content) return { text: answer };
	const notices = new Set(
		Object.entries(content.disclosures ?? {})
			.filter(([, notice]) => notice.always)
			.map(([key]) => key),
	);
	const links = new Set<string>();
	const text = answer
		.replace(MARKER, (_marker, kind: string, key: string) => {
			if (kind === "notice") notices.add(key);
			else links.add(key);
			return "";
		})
		.trim();
	const disclosureItems = [...notices].flatMap((key) =>
		Object.hasOwn(content.disclosures ?? {}, key)
			? [{ text: content.disclosures![key]!.text }]
			: [],
	);
	const linkItems = [...links].flatMap((key) =>
		Object.hasOwn(content.links ?? {}, key)
			? [{ ...content.links![key]! }]
			: [],
	);
	const extensions: Attached = {
		...(disclosureItems.length
			? { disclosures: { items: disclosureItems } }
			: {}),
		...(linkItems.length ? { links: { items: linkItems } } : {}),
	};
	return Object.keys(extensions).length ? { text, extensions } : { text };
}

/**
 * The message as one reader may receive it. Content of an extension the
 * request does not declare moves into the text, so no notice is lost.
 */
export function messageForReader(
	message: Message,
	declared: readonly PoppyMessageExtension[],
): Message {
	if (message.role !== "company" || !message.extensions) return message;
	const { extensions, ...plain } = message;
	const { disclosures, links } = extensions as Attached;
	const sent: Attached = {};
	const written: string[] = [];
	if (disclosures) {
		if (declared.includes("disclosures")) sent.disclosures = disclosures;
		else written.push(...disclosures.items.map((item) => item.text));
	}
	if (links) {
		if (declared.includes("links")) sent.links = links;
		else
			written.push(
				...links.items.map(({ title, url }) =>
					title ? `${title}: ${url}` : url,
				),
			);
	}
	return {
		...plain,
		text: [plain.text, ...written].filter(Boolean).join("\n\n"),
		...(Object.keys(sent).length ? { extensions: sent as JsonValue } : {}),
	};
}
