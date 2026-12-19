interface PortableSpan {
	_type: "span";
	_key: string;
	text: string;
	marks: string[];
}

type PortableBlock = {
	_type: "block";
	_key: string;
	style: "normal" | "h2" | "h3" | "blockquote";
	children: PortableSpan[];
	markDefs: [];
	listItem?: "bullet" | "number";
	level?: number;
};

export function markdownToPortableText(markdown: string): {
	blocks: PortableBlock[];
} {
	const blocks: PortableBlock[] = [];
	let paragraph: string[] = [];

	const pushBlocks = (nextBlocks: PortableBlock[]) => {
		blocks.push(...nextBlocks);
	};

	const flushParagraph = () => {
		const text = paragraph.join(" ").trim();
		paragraph = [];
		if (text) pushBlocks(createTextBlocks(text, "normal"));
	};

	for (const rawLine of markdown.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) {
			flushParagraph();
			continue;
		}

		const h2 = /^##\s+(.+)$/.exec(line);
		if (h2) {
			flushParagraph();
			pushBlocks([createBlock(h2[1]!, "h2")]);
			continue;
		}

		const h3 = /^###\s+(.+)$/.exec(line);
		if (h3) {
			flushParagraph();
			pushBlocks([createBlock(h3[1]!, "h3")]);
			continue;
		}

		const bullet = /^[-*]\s+(.+)$/.exec(line);
		if (bullet) {
			flushParagraph();
			pushBlocks(createTextBlocks(bullet[1]!, "normal", "bullet"));
			continue;
		}

		const numbered = /^\d+\.\s+(.+)$/.exec(line);
		if (numbered) {
			flushParagraph();
			pushBlocks(createTextBlocks(numbered[1]!, "normal", "number"));
			continue;
		}

		const quote = /^>\s+(.+)$/.exec(line);
		if (quote) {
			flushParagraph();
			pushBlocks(createTextBlocks(quote[1]!, "blockquote"));
			continue;
		}

		paragraph.push(line);
	}

	flushParagraph();
	return { blocks };
}

function createTextBlocks(
	text: string,
	style: PortableBlock["style"],
	listItem?: PortableBlock["listItem"],
): PortableBlock[] {
	return chunkBlockText(stripInlineMarkdown(text)).map((chunk) =>
		createBlock(chunk, style, listItem),
	);
}

function createBlock(
	text: string,
	style: PortableBlock["style"],
	listItem?: PortableBlock["listItem"],
): PortableBlock {
	return {
		_type: "block",
		_key: key("b"),
		style,
		children: [
			{
				_type: "span",
				_key: key("s"),
				text,
				marks: [],
			},
		],
		markDefs: [],
		...(listItem ? { listItem, level: 1 } : {}),
	};
}

function chunkBlockText(text: string): string[] {
	const chunks: string[] = [];
	let current = "";
	for (const word of text.split(/(\s+)/)) {
		if (current.length + word.length > 180) {
			if (current) chunks.push(current);
			current = word.length > 180 ? "" : word;
			if (word.length > 180) {
				for (let i = 0; i < word.length; i += 180) {
					chunks.push(word.slice(i, i + 180));
				}
			}
			continue;
		}
		current += word;
	}
	if (current) chunks.push(current);

	return chunks.length > 0 ? chunks : [""];
}

function stripInlineMarkdown(text: string): string {
	return text
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/_([^_]+)_/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/`([^`]+)`/g, "$1");
}

function key(prefix: string): string {
	return `${prefix}${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
}
