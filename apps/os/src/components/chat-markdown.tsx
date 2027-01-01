import {
	Check,
	Code,
	Copy,
	FlowArrow,
	GithubLogo,
	GoogleLogo,
	SlackLogo,
	YoutubeLogo,
	OpenAiLogo,
	Globe,
} from "@phosphor-icons/react";
import { WithTooltip } from "@/components/kumo/tooltip";
import {
	Children,
	cloneElement,
	Component,
	createContext,
	type ComponentProps,
	isValidElement,
	memo,
	type MouseEvent,
	type ReactElement,
	type ReactNode,
	useContext,
	useState,
} from "react";
import ReactMarkdown, {
	type Components,
	type ExtraProps,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { Button } from "@/components/kumo/button";
import { CodeBlock, CodeInline } from "@/components/kumo/code";
import { Link } from "@/components/kumo/link";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { CHAT_DETAILS_LANGUAGE } from "@tedix/api-contract/utils/finished-work-reply";
import { ChatDiagram } from "./chat-diagram";
import { ChatFormula } from "./chat-formula";
import { PdfPageLink } from "./chat-pdf-page-link";
import { ChatReplyDetails } from "./chat-reply-details";
import { useCopyText } from "@/hooks/use-copy-text";
import { type CopyContent, tableContent } from "@/lib/reply-clipboard";
import { outputIdFromHref, pdfPageFromHref } from "@/lib/output-navigation";
import {
	rehypeStripDirectionControls,
	sanitizeUntrustedMarkdown,
	sanitizeUntrustedText,
} from "@/lib/untrusted-text";
import {
	ChatOutputLinkContext,
	isPlainPrimaryClick,
	resolveChatMarkdownHref,
} from "./chat-markdown-links";
import {
	formulaDelimiters,
	remarkAppPaths,
	remarkCodeText,
	remarkDrawnBlocks,
	remarkFactoryRunTable,
	remarkLineBreaks,
} from "./chat-markdown-plugins";
import "./chat-markdown.css";

/**
 * The shape of the hast node `react-markdown` hands each component. Declared
 * locally rather than imported from `hast`, which is only a transitive
 * dependency here.
 */
interface MarkdownNode {
	type: string;
	tagName?: string;
	value?: string;
	properties?: { className?: unknown; dataClosed?: unknown };
	children?: MarkdownNode[];
}

const ReplyLabels = createContext<ReadonlyMap<object, string> | null>(null);

function cellText(node: MarkdownNode): string {
	return node.value ?? node.children?.map(cellText).join("") ?? "";
}

/** An address or a hash: longer than any word or number a column should fit. */
function hasLongText(node: unknown): boolean {
	return /\S{25,}/.test(cellText(node as MarkdownNode));
}

// Keep short comparisons side by side. Wider tables use Kumo's stacked
// layout on phones only when every column has a readable label.
function ReplyTable({ node, children }: ComponentProps<"table"> & ExtraProps) {
	const rows =
		(node as MarkdownNode | undefined)?.children?.flatMap(
			(section) =>
				section.children?.filter((child) => child.tagName === "tr") ?? [],
		) ?? [];
	const headers =
		rows[0]?.children
			?.filter((cell) => cell.tagName === "th")
			.map((cell) => cellText(cell).trim()) ?? [];
	const labels = new Map<object, string>();
	if (headers.length > 3 && headers.every(Boolean)) {
		for (const row of rows.slice(1))
			row.children
				?.filter((cell) => cell.tagName === "td")
				.forEach((cell, i) => {
					const label = headers[i];
					if (label) labels.set(cell, label);
				});
	}
	return (
		<ReplyLabels.Provider value={labels}>
			<div className="chat-markdown-table-frame">
				<Table
					containerClassName="chat-markdown-table"
					scrollLabel="Reply table"
					mobileLayout={labels.size ? "stacked" : "scroll"}
				>
					{children}
				</Table>
				<div className="chat-markdown-table-copy">
					<CopyBlockButton
						label="Copy table"
						content={() =>
							tableContent(
								rows.map((row) =>
									(row.children ?? [])
										.filter((cell) => /^t[hd]$/.test(cell.tagName ?? ""))
										.map(cellText),
								),
							)
						}
					/>
				</div>
			</div>
		</ReplyLabels.Provider>
	);
}

function ReplyCell({
	node,
	style,
	children,
}: ComponentProps<"td"> & ExtraProps) {
	const labels = useContext(ReplyLabels);
	return (
		<TableCell
			label={node && labels?.get(node)}
			data-long-text={hasLongText(node) || undefined}
			style={style}
			className="whitespace-normal py-2 align-top group-data-[mobile-layout=stacked]/table:max-sm:py-1"
		>
			{children}
		</TableCell>
	);
}

function markdownText(children: ReactNode): string {
	let text = "";
	Children.forEach(children, (child) => {
		if (typeof child === "string" || typeof child === "number") {
			text += child;
		} else if (isValidElement(child)) {
			text += markdownText((child.props as { children?: ReactNode }).children);
		}
	});
	return text;
}

/**
 * `react-markdown` renders a fenced block as `pre > code`, so the block is
 * claimed in the `pre` slot: `CodeBlock` brings its own `<pre>`, and reading
 * the fence off the hast node (rather than off the `code` component's
 * `className`) keeps an unlabelled fence a block instead of silently
 * degrading it to inline code.
 */
function fencedCode(
	node: MarkdownNode | undefined,
): { code: string; lang: string; closed: boolean } | null {
	const codeNode = node?.children?.find(
		(child) => child.type === "element" && child.tagName === "code",
	);
	if (!codeNode) return null;
	const classes = codeNode.properties?.className;
	const lang = (Array.isArray(classes) ? classes : [])
		.map(String)
		.find((name) => name.startsWith("language-"))
		?.slice("language-".length);
	const code = (codeNode.children ?? [])
		.map((child) => (child.type === "text" ? (child.value ?? "") : ""))
		.join("")
		.replace(/\n$/, "");
	return {
		code,
		lang: lang || "text",
		closed: codeNode.properties?.dataClosed === "true",
	};
}

/** How a block names its language to a reader. */
const CODE_LABELS: Record<string, string> = {
	bash: "Shell",
	css: "CSS",
	csv: "CSV",
	diff: "Changes",
	html: "HTML",
	js: "JavaScript",
	javascript: "JavaScript",
	json: "JSON",
	jsonc: "JSON",
	jsx: "JSX",
	markdown: "Markdown",
	md: "Markdown",
	mermaid: "Diagram",
	py: "Python",
	python: "Python",
	sh: "Shell",
	shell: "Shell",
	sql: "SQL",
	toml: "TOML",
	ts: "TypeScript",
	tsx: "TSX",
	typescript: "TypeScript",
	xml: "XML",
	yaml: "YAML",
	yml: "YAML",
	zsh: "Shell",
};

function codeLabel(lang: string): string {
	const key = lang.toLowerCase();
	return Object.hasOwn(CODE_LABELS, key) ? CODE_LABELS[key]! : lang;
}

/** A raw dump longer than this many lines starts folded. */
const FOLD_ABOVE_LINES = 24;
/** How many lines a folded block shows. */
const FOLDED_LINES = 20;

function CopyBlockButton({
	label: idleLabel,
	content,
}: {
	label: string;
	content: () => string | CopyContent;
}) {
	const { copied, copy } = useCopyText();
	const label = copied ? "Copied" : idleLabel;
	return (
		<WithTooltip label={label}>
			<Button
				type="button"
				variant="ghost"
				size="icon-xs"
				aria-label={label}
				icon={copied ? <Check size={14} /> : <Copy size={14} />}
				onClick={async () => {
					if (!(await copy(content()))) toast.error("Could not copy");
				}}
			/>
		</WithTooltip>
	);
}

/**
 * A code block in a reply: a header naming the language with a copy button
 * and a body that scrolls sideways instead of wrapping. A fenced block is
 * code the reply wrote, so it shows every line; a reply that is only a raw
 * JSON dump is output, folded to its first lines until the reader asks for
 * the rest. Tool logs fold in their own step detail. Copy always takes the
 * whole block.
 */
function ChatCodeBlock({
	code,
	lang,
	fold,
	diagram = false,
	highlight = true,
}: {
	code: string;
	lang: string;
	fold: boolean;
	/** Shows the diagram the code describes; the code is a click away. */
	diagram?: boolean;
	/** Imported code stays plain and doesn't load syntax highlighting assets. */
	highlight?: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	const [drawn, setDrawn] = useState<"yes" | "failed" | null>(null);
	const [showCode, setShowCode] = useState(false);
	const drawing = diagram && drawn === "yes" && !showCode;
	const lines = code.split("\n");
	const foldable = fold && lines.length > FOLD_ABOVE_LINES;
	const folded = foldable && !expanded;
	const visibleCode = folded ? lines.slice(0, FOLDED_LINES).join("\n") : code;
	const bodyClass = "chat-markdown-code-body px-3 py-2.5";
	return (
		<div
			className="chat-markdown-code"
			data-slot="chat-markdown-code"
			data-folded={folded ? "true" : undefined}
		>
			<div className="chat-markdown-code-header">
				<span className="chat-markdown-code-lang">
					{lang === "text" ? null : codeLabel(lang)}
				</span>
				{diagram && drawn === "failed" ? (
					<Text as="span" role="caption" tone="secondary">
						This diagram could not be drawn
					</Text>
				) : null}
				<span className="ml-auto flex items-center">
					{diagram && drawn === "yes" ? (
						<WithTooltip label={showCode ? "Show diagram" : "Show code"}>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								aria-label={showCode ? "Show diagram" : "Show code"}
								icon={showCode ? <FlowArrow size={14} /> : <Code size={14} />}
								onClick={() => setShowCode(!showCode)}
							/>
						</WithTooltip>
					) : null}
					<CopyBlockButton label="Copy code" content={() => code} />
				</span>
			</div>
			{diagram && drawn !== "failed" ? (
				<ChatDiagram
					source={code}
					hidden={!drawing}
					onDrawn={() => setDrawn("yes")}
					onFail={() => setDrawn("failed")}
				/>
			) : null}
			{!drawing &&
				(highlight ? (
					<CodeBlock
						code={visibleCode}
						lang={lang}
						variant="plain"
						className={`${bodyClass} rounded-none bg-transparent`}
					/>
				) : (
					<div className={bodyClass}>
						<pre>
							<code>{visibleCode}</code>
						</pre>
					</div>
				))}
			{foldable ? (
				<div className="chat-markdown-code-more">
					<Button
						type="button"
						variant="ghost"
						size="xs"
						aria-expanded={expanded}
						onClick={() => setExpanded((value) => !value)}
					>
						{expanded ? "Show fewer lines" : `Show all ${lines.length} lines`}
					</Button>
				</div>
			) : null}
		</div>
	);
}

/**
 * A reply that is nothing but a JSON object or array: a raw dump, shown as a
 * code block rather than run together as prose.
 */
function jsonDump(content: string): string | null {
	const trimmed = content.trim();
	if (!/^[[{]/.test(trimmed)) return null;
	try {
		JSON.parse(trimmed);
		return trimmed;
	} catch {
		return null;
	}
}

/**
 * A fenced block of a reply. A `details` fence is the reply's closed section,
 * written as Markdown. This stays one component across renders, so an open
 * section or an unfolded block does not close while the chat updates.
 */
function ReplyBlock({ node, children }: ComponentProps<"pre"> & ExtraProps) {
	const fenced = fencedCode(node as MarkdownNode | undefined);
	if (!fenced)
		return <pre className="max-w-full overflow-x-auto">{children}</pre>;
	if (fenced.lang === CHAT_DETAILS_LANGUAGE)
		return (
			<ChatReplyDetails>
				<ChatMarkdown content={fenced.code} />
			</ChatReplyDetails>
		);
	if (fenced.lang === "math" && fenced.closed)
		return <ChatFormula display source={fenced.code} />;
	return (
		<ChatCodeBlock
			code={fenced.code}
			diagram={fenced.lang === "mermaid" && fenced.closed}
			fold={false}
			lang={fenced.lang}
		/>
	);
}

/** Stable across renders for the same reason as `ReplyBlock`. */
function ReplyCode({ className, children }: ComponentProps<"code">) {
	return className === "chat-formula" ? (
		<ChatFormula source={markdownText(children)} />
	) : (
		<CodeInline>{children}</CodeInline>
	);
}

/**
 * The parts of a reply that do not depend on the chat around it. One object
 * for every render: a component made during a render is a new one to React,
 * which would draw a diagram in a list again with each word that arrives.
 */
const proseComponents: Components = {
	// Lists stay components, not plain tags: only a component element
	// carries its `node`, which a caller's `li` override reads to find
	// a nested list.
	ul: ({ className, children }) => <ul className={className}>{children}</ul>,
	ol: ({ className, start, children }) => (
		<ol className={className} start={start}>
			{children}
		</ol>
	),
	li: ({ className, children }) => {
		const taskLabel = className?.includes("task-list-item")
			? markdownText(children).trim()
			: null;
		let inputLabelled = false;
		const renderedChildren = taskLabel
			? Children.map(children, (child) => {
					if (!inputLabelled && isValidElement(child)) {
						inputLabelled = true;
						return cloneElement(
							child as ReactElement<{ "aria-label"?: string }>,
							{ "aria-label": taskLabel },
						);
					}
					return child;
				})
			: children;
		return <li className={className}>{renderedChildren}</li>;
	},
	input: ({ type, checked, "aria-label": ariaLabel }) =>
		type === "checkbox" ? (
			<input
				type="checkbox"
				checked={checked}
				aria-label={ariaLabel}
				readOnly
				disabled
				className="mr-2 size-3.5 align-middle accent-[var(--primary)]"
			/>
		) : null,
	table: ReplyTable,
	thead: ({ children }) => <TableHeader>{children}</TableHeader>,
	tbody: ({ children }) => <TableBody>{children}</TableBody>,
	tr: ({ children }) => <TableRow>{children}</TableRow>,
	th: ({ children, style }) => (
		<TableHead
			style={style}
			className="h-auto py-2 whitespace-normal align-top"
		>
			{children}
		</TableHead>
	),
	td: ReplyCell,
};

// Typography lives in `chat-markdown.css`.
const markdownClassName =
	"chat-markdown min-w-0 max-w-full [overflow-wrap:anywhere] text-kumo-default";

/** Formats archive text without rendering media or enabling external navigation. */
export function ImportedChatMarkdown({
	content,
	chatHref,
}: {
	content: string;
	chatHref: (destination: string) => string | null;
}) {
	return (
		<div className={markdownClassName}>
			<ReactMarkdown
				allowedElements={[
					"a",
					"img",
					"p",
					"br",
					"hr",
					"blockquote",
					"em",
					"strong",
					"del",
					"h1",
					"h2",
					"h3",
					"h4",
					"h5",
					"h6",
					"ul",
					"ol",
					"li",
					"input",
					"pre",
					"code",
					"table",
					"thead",
					"tbody",
					"tr",
					"th",
					"td",
				]}
				remarkPlugins={[remarkGfm, remarkLineBreaks]}
				rehypePlugins={[rehypeStripDirectionControls]}
				// Raw HTML is plain text by default. Library-parsed URLs go only
				// to the text renderers below or through the chat route validator.
				urlTransform={(url) => url}
				components={{
					...proseComponents,
					a: ({ href, children }) => {
						const label = markdownText(children);
						const destination = href && label.trim() && chatHref(href);
						if (destination)
							return (
								<Link variant="prose" href={destination}>
									{children}
								</Link>
							);
						return (
							<span>
								{children}
								{href && href !== label && ` (${href})`}
							</span>
						);
					},
					img: ({ alt, src }) => `![${alt ?? ""}](${src ?? ""})`,
					pre: ({ node, children }) => {
						const fenced = fencedCode(node as MarkdownNode | undefined);
						return fenced ? (
							<ChatCodeBlock
								code={fenced.code}
								lang={fenced.lang}
								fold={false}
								highlight={false}
							/>
						) : (
							<pre>{children}</pre>
						);
					},
					code: ({ children }) => <CodeInline>{children}</CodeInline>,
				}}
			>
				{sanitizeUntrustedText(content)}
			</ReactMarkdown>
		</div>
	);
}

// Keep chat private: never send link destinations to a favicon service.
const siteIcons = new Map([
	["github.com", GithubLogo],
	["docs.google.com", GoogleLogo],
	["drive.google.com", GoogleLogo],
	["mail.google.com", GoogleLogo],
	["slack.com", SlackLogo],
	["app.slack.com", SlackLogo],
	["youtube.com", YoutubeLogo],
	["www.youtube.com", YoutubeLogo],
	["youtu.be", YoutubeLogo],
	["chatgpt.com", OpenAiLogo],
]);

function ReplyLink({ href, children }: ComponentProps<"a"> & ExtraProps) {
	const { openOutput } = useContext(ChatOutputLinkContext);
	const resolved = resolveChatMarkdownHref(href);
	if (!resolved) return <span>{children}</span>;
	if (resolved.external) {
		const url = URL.parse(resolved.href);
		const raw = url && children === href;
		const Icon = url && (siteIcons.get(url.hostname) ?? (raw ? Globe : null));
		return (
			<Link
				variant="prose"
				href={resolved.href}
				target="_blank"
				rel="noopener noreferrer"
				title={raw ? resolved.href : undefined}
			>
				{Icon && (
					<Icon
						aria-hidden
						size={14}
						className="mr-1 inline-block align-text-bottom"
					/>
				)}
				{raw
					? url.host +
						(url.pathname === "/" ? "" : url.pathname) +
						(url.search || url.hash ? "…" : "")
					: children}
			</Link>
		);
	}
	const outputId = outputIdFromHref(resolved.href);
	const search = outputId
		? URL.parse(resolved.href, "https://os.invalid")?.searchParams
		: undefined;
	const versionedSource =
		search?.has("sourceVersion") || search?.has("sourceLocation");
	const page = pdfPageFromHref(resolved.href);
	if (outputId && page && !versionedSource)
		return (
			<PdfPageLink href={resolved.href} outputId={outputId} page={page}>
				{children}
			</PdfPageLink>
		);
	// Versioned sources need the detail route to open the saved passage.
	// Ordinary file links can open the current file in the workspace pane.
	if (!outputId || !openOutput || versionedSource)
		return (
			<Link variant="prose" href={resolved.href}>
				{children}
			</Link>
		);
	return (
		<Link
			variant="prose"
			render={<a href={resolved.href} />}
			onClick={(event: MouseEvent<HTMLAnchorElement>) => {
				if (!isPlainPrimaryClick(event)) return;
				event.preventDefault();
				openOutput(outputId);
			}}
		>
			{children}
		</Link>
	);
}

/**
 * Text that cannot be formatted is shown as it was written. Without this, one
 * reply takes down the page it is on, every time its chat is opened.
 */
class PlainTextOnError extends Component<
	{ content: string; children: ReactNode },
	{ content: string; failed: boolean }
> {
	override state = { content: this.props.content, failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	/** A reply that is still being written is tried again with its next words. */
	static getDerivedStateFromProps(
		{ content }: { content: string },
		state: { content: string },
	) {
		return content === state.content ? null : { content, failed: false };
	}

	override render() {
		return this.state.failed ? (
			<div className={`${markdownClassName} whitespace-pre-wrap`}>
				{sanitizeUntrustedText(this.props.content)}
			</div>
		) : (
			this.props.children
		);
	}
}

/**
 * Safe rich-text rendering for durable chat content. Raw HTML remains text.
 * Formatting is slow on a phone, so the same text is not formatted again.
 */
export const ChatMarkdown = memo(function ChatMarkdown({
	content,
	preserveLineBreaks = false,
	components,
}: {
	content: string;
	/**
	 * Chat messages and drafts keep single new lines. Leave it off for longer
	 * Markdown files, whose source may be wrapped at a fixed width.
	 */
	preserveLineBreaks?: boolean;
	components?: Components;
}) {
	// `skipHtml` discards raw HTML nodes; `sanitizeUntrustedMarkdown` escapes the
	// angle brackets first, so the operator keeps a literal transcript, and
	// strips the bidi controls that would let it render out of order. It is the
	// SAME chokepoint the live cards use — see `@/lib/untrusted-text`.
	//
	// The string pass alone is NOT sufficient here, and only here: the parser
	// decodes `&#x202E;` / `&#8238;` into a live control AFTER it ran, so
	// `rehypeStripDirectionControls` re-strips the decoded tree. Both halves
	// stay — the string pass is what keeps a control out of the markdown
	// grammar itself.
	const markdown = sanitizeUntrustedMarkdown(formulaDelimiters(content));
	const dump = jsonDump(content);
	if (dump) {
		return (
			<div className={markdownClassName}>
				{/* A bare JSON dump is raw output, not code someone asked for. */}
				<ChatCodeBlock code={sanitizeUntrustedText(dump)} fold lang="json" />
			</div>
		);
	}
	return (
		<PlainTextOnError content={content}>
			<div className={markdownClassName}>
				<ReactMarkdown
					skipHtml
					remarkPlugins={[
						remarkGfm,
						// One dollar sign is a price, not a formula.
						[remarkMath, { singleDollarTextMath: false }],
						remarkAppPaths,
						remarkCodeText,
						remarkDrawnBlocks,
						remarkFactoryRunTable,
						...(preserveLineBreaks ? [remarkLineBreaks] : []),
					]}
					rehypePlugins={[rehypeStripDirectionControls]}
					components={{
						...proseComponents,
						pre: ReplyBlock,
						code: ReplyCode,
						a: ReplyLink,
						...components,
					}}
				>
					{markdown}
				</ReactMarkdown>
			</div>
		</PlainTextOnError>
	);
});
