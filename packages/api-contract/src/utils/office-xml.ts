export interface XmlElement {
	name: string;
	attrs: Record<string, string>;
	children: Array<XmlElement | string>;
}

const ENTITIES: Record<string, string> = {
	lt: "<",
	gt: ">",
	amp: "&",
	quot: '"',
	apos: "'",
};

function decodeEntities(text: string) {
	if (!text.includes("&")) return text;
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity) => {
		if (entity[0] === "#") {
			const code =
				entity[1] === "x" || entity[1] === "X"
					? Number.parseInt(entity.slice(2), 16)
					: Number.parseInt(entity.slice(1), 10);
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
				? String.fromCodePoint(code)
				: match;
		}
		return ENTITIES[entity] ?? match;
	});
}

const ATTRIBUTE = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

interface XmlHandlers {
	open(name: string, attrs: Record<string, string>, selfClosing: boolean): void;
	close(name: string): void;
	text(text: string): void;
}

/** Streams tags and text. Entity declarations are never expanded. */
export function scanXml(xml: string, handlers: XmlHandlers) {
	let index = 0;
	while (index < xml.length) {
		const lt = xml.indexOf("<", index);
		if (lt === -1) {
			const tail = xml.slice(index);
			if (tail) handlers.text(decodeEntities(tail));
			break;
		}
		if (lt > index) handlers.text(decodeEntities(xml.slice(index, lt)));
		if (xml.startsWith("<!--", lt)) {
			const end = xml.indexOf("-->", lt + 4);
			index = end === -1 ? xml.length : end + 3;
		} else if (xml.startsWith("<![CDATA[", lt)) {
			const end = xml.indexOf("]]>", lt + 9);
			handlers.text(xml.slice(lt + 9, end === -1 ? xml.length : end));
			index = end === -1 ? xml.length : end + 3;
		} else if (xml[lt + 1] === "?" || xml[lt + 1] === "!") {
			const end = xml.indexOf(">", lt);
			index = end === -1 ? xml.length : end + 1;
		} else if (xml[lt + 1] === "/") {
			const end = xml.indexOf(">", lt);
			handlers.close(xml.slice(lt + 2, end === -1 ? xml.length : end).trim());
			index = end === -1 ? xml.length : end + 1;
		} else {
			let end = lt + 1;
			let quote = "";
			for (; end < xml.length; end += 1) {
				const char = xml[end];
				if (quote) {
					if (char === quote) quote = "";
				} else if (char === '"' || char === "'") quote = char;
				else if (char === ">") break;
			}
			const raw = xml.slice(lt + 1, end);
			const selfClosing = raw.endsWith("/");
			const body = selfClosing ? raw.slice(0, -1) : raw;
			const nameEnd = body.search(/[\s]/);
			const name = nameEnd === -1 ? body : body.slice(0, nameEnd);
			const attrs: Record<string, string> = {};
			if (nameEnd !== -1) {
				for (const match of body.slice(nameEnd).matchAll(ATTRIBUTE))
					attrs[match[1]!] = decodeEntities(match[3] ?? match[4] ?? "");
			}
			handlers.open(name, attrs, selfClosing);
			if (selfClosing) handlers.close(name);
			index = end + 1;
		}
	}
}

export function parseXml(xml: string): XmlElement {
	const root: XmlElement = { name: "#document", attrs: {}, children: [] };
	const stack = [root];
	scanXml(xml, {
		open(name, attrs) {
			const element: XmlElement = { name, attrs, children: [] };
			stack.at(-1)!.children.push(element);
			stack.push(element);
		},
		close() {
			if (stack.length > 1) stack.pop();
		},
		text(text) {
			stack.at(-1)!.children.push(text);
		},
	});
	return root;
}

export function localName(name: string) {
	const colon = name.indexOf(":");
	return colon === -1 ? name : name.slice(colon + 1);
}

export function attr(element: XmlElement, name: string) {
	for (const [key, value] of Object.entries(element.attrs))
		if (localName(key) === name) return value;
	return undefined;
}

/** The relationship id (`r:id`), not a plain `id` beside it. */
export function relationshipId(element: XmlElement) {
	for (const [key, value] of Object.entries(element.attrs))
		if (key.includes(":") && localName(key) === "id") return value;
	return undefined;
}

export function childElements(element: XmlElement, name?: string) {
	return element.children.filter(
		(child): child is XmlElement =>
			typeof child !== "string" && (!name || localName(child.name) === name),
	);
}

export function firstChild(element: XmlElement, name: string) {
	return childElements(element, name)[0];
}

export function* descendants(
	element: XmlElement,
	name: string,
): Generator<XmlElement> {
	for (const child of childElements(element)) {
		if (localName(child.name) === name) yield child;
		yield* descendants(child, name);
	}
}

export function relationships(xml: string | null, base: string) {
	const targets = new Map<string, { target: string; type: string }>();
	if (!xml) return targets;
	for (const rel of descendants(parseXml(xml), "Relationship")) {
		const id = attr(rel, "Id");
		const target = attr(rel, "Target");
		if (!id || !target || attr(rel, "TargetMode") === "External") continue;
		targets.set(id, {
			target: resolvePart(base, target),
			type: attr(rel, "Type") ?? "",
		});
	}
	return targets;
}

/** Resolves a relationship target against the folder of the part that names it. */
function resolvePart(base: string, target: string) {
	const parts = target.startsWith("/") ? [] : base.split("/").filter(Boolean);
	for (const segment of target.split("/")) {
		if (!segment || segment === ".") continue;
		if (segment === "..") parts.pop();
		else parts.push(segment);
	}
	return parts.join("/");
}

export function relsPath(part: string) {
	const slash = part.lastIndexOf("/");
	return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
}

export function folder(part: string) {
	return part.slice(0, part.lastIndexOf("/") + 1);
}

export function xmlText(element: XmlElement | undefined): string {
	if (!element) return "";
	return element.children
		.map((child) => (typeof child === "string" ? child : xmlText(child)))
		.join("");
}

export function firstDescendant(element: XmlElement, name: string) {
	return descendants(element, name).next().value as XmlElement | undefined;
}

export function decodeText(bytes: Uint8Array) {
	if (bytes[0] === 0xff && bytes[1] === 0xfe)
		return new TextDecoder("utf-16le").decode(bytes.subarray(2));
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
			bytes,
		);
	} catch {
		// Older spreadsheet exports write single-byte text; keep every character readable.
		return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
	}
}
