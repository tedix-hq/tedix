import { validateUrl } from "@tedix/ssrf-guard";

export const WEB_FETCH_MAX_CHARS = 40_000;
export const WEB_FETCH_MAX_HEADINGS = 100;
const MAX_HEADING_CHARS = 300;
const MAX_URL_LENGTH = 2_048;

/** One h1-h6 element of the served HTML, in page order. */
export interface WebHeading {
	level: number;
	text: string;
}

/** Throws a plain-English error when the URL may not be fetched. */
export function checkWebUrl(raw: unknown): URL {
	if (typeof raw !== "string" || !raw.trim())
		throw new Error("web.fetch needs a URL");
	if (raw.length > MAX_URL_LENGTH) throw new Error("That URL is too long");
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new Error("That is not a valid URL");
	}
	if (url.protocol !== "https:")
		throw new Error("Only https web pages can be read");
	if (url.username || url.password)
		throw new Error("URLs with a user name or password cannot be read");
	const blocked = validateUrl(url.toString());
	if (blocked)
		throw new Error(`That address cannot be read (${blocked.toLowerCase()})`);
	return url;
}

/** The domain an approval covers: the host without a leading "www.". */
export function approvalDomain(url: URL): string {
	return url.hostname
		.toLowerCase()
		.replace(/\.$/, "")
		.replace(/^www\./, "");
}

const SKIPPED_ELEMENTS = [
	"script",
	"style",
	"noscript",
	"template",
	"svg",
	"iframe",
	"head",
];
const BLOCK_ELEMENTS =
	"p,div,section,article,main,header,footer,aside,nav,li,ul,ol,tr,table,blockquote,pre,br,hr,dt,dd,figure,figcaption";

/** Readable text from an HTML page: title, headings, paragraphs and list items. */
export async function htmlToReadableText(
	html: string,
): Promise<{ title: string; headings: WebHeading[]; text: string }> {
	let title = "";
	let out = "";
	let skipDepth = 0;
	const headings: WebHeading[] = [];
	let heading: WebHeading | null = null;
	const push = (piece: string) => {
		if (out.length < WEB_FETCH_MAX_CHARS * 2) out += piece;
	};
	const skip = {
		element(element: Element) {
			skipDepth += 1;
			element.onEndTag(() => {
				skipDepth = Math.max(0, skipDepth - 1);
			});
		},
	};
	let rewriter = new HTMLRewriter().on("title", {
		text(chunk) {
			title += chunk.text;
		},
	});
	for (const tag of SKIPPED_ELEMENTS) rewriter = rewriter.on(tag, skip);
	rewriter = rewriter
		.on("h1,h2,h3,h4,h5,h6", {
			element(element) {
				const level = Number(element.tagName.slice(1)) || 2;
				push(`\n\n${"#".repeat(level)} `);
				const current = skipDepth > 0 ? null : { level, text: "" };
				if (current && headings.length < WEB_FETCH_MAX_HEADINGS)
					headings.push(current);
				heading = current;
				element.onEndTag(() => {
					push("\n\n");
					if (heading === current) heading = null;
				});
			},
		})
		.on(BLOCK_ELEMENTS, {
			element(element) {
				push(element.tagName === "li" ? "\n- " : "\n");
			},
		})
		.on("a[href]", {
			element(element) {
				const href = element.getAttribute("href") ?? "";
				if (!/^https?:\/\//i.test(href)) return;
				element.onEndTag(() => push(` (${href})`));
			},
		})
		.on("*", {
			text(chunk) {
				if (skipDepth > 0) return;
				push(chunk.text);
				if (heading && heading.text.length < MAX_HEADING_CHARS * 2)
					heading.text += chunk.text;
			},
		});
	await rewriter.transform(new Response(html)).arrayBuffer();
	const text = decodeEntities(out)
		.replace(/[ \t\f\v ]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n- (?=\n)/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return {
		title: oneLine(title),
		headings: headings.map(({ level, text }) => ({
			level,
			text: oneLine(text).slice(0, MAX_HEADING_CHARS),
		})),
		text,
	};
}

function oneLine(value: string): string {
	return decodeEntities(value).replace(/\s+/g, " ").trim();
}

const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	mdash: "—",
	ndash: "–",
	hellip: "…",
	copy: "©",
	rsquo: "’",
	lsquo: "‘",
	rdquo: "”",
	ldquo: "“",
};

function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
		const key = String(code);
		if (key[0] === "#") {
			const point =
				key[1] === "x" || key[1] === "X"
					? Number.parseInt(key.slice(2), 16)
					: Number.parseInt(key.slice(1), 10);
			return Number.isFinite(point) && point > 0 && point <= 0x10ffff
				? String.fromCodePoint(point)
				: match;
		}
		return NAMED_ENTITIES[key.toLowerCase()] ?? match;
	});
}
