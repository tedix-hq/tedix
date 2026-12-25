import type { ReactNode } from "react";
import { ChatMarkdown } from "@/components/chat-markdown";
import { resolveChatMarkdownHref } from "@/components/chat-markdown-links";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { OS_COPY } from "@/shared/os-copy";

/** Keep the proposal readable without losing the complete source text. */
export function DecisionProposalBody({ body }: { body: string }) {
	return (
		<div className="fd-proposal-body">
			<ChatMarkdown
				content={body}
				components={{
					a: ({ href, children }) => (
						<DecisionLink href={href}>{children}</DecisionLink>
					),
				}}
			/>
		</div>
	);
}

/** A link with a readable label: a raw URL reads as "Open Work record". */
function DecisionLink({
	href,
	children,
}: {
	href: string | undefined;
	children: ReactNode;
}) {
	const resolved = resolveChatMarkdownHref(href);
	if (!resolved) return <span>{children}</span>;
	const bare =
		typeof children === "string" &&
		(/^https?:\/\//.test(children) || children === href);
	return (
		<Badge
			variant="secondary"
			className="h-auto max-w-full [overflow-wrap:anywhere]"
		>
			<Link
				href={resolved.href}
				variant="plain"
				{...(resolved.external
					? { target: "_blank", rel: "noopener noreferrer" }
					: {})}
			>
				{bare ? linkTitle(resolved.href) : children}
			</Link>
		</Badge>
	);
}

/**
 * One line of card copy with the markdown people expect: `code` in
 * monospace, **bold**, and links with readable labels.
 */
export function InlineMarkdown({ text }: { text: string }) {
	const parts = text.split(
		/(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\s]+\)|https?:\/\/[^\s<>)]+)/g,
	);
	return (
		<>
			{parts.map((part, index) => {
				if (index % 2 === 0) return part;
				if (part.startsWith("`"))
					return (
						<code key={index} className="fd-inline-code">
							{part.slice(1, -1)}
						</code>
					);
				if (part.startsWith("**"))
					return <strong key={index}>{part.slice(2, -2)}</strong>;
				const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
				return (
					<DecisionLink key={index} href={link ? link[2] : part}>
						{link ? link[1] : part}
					</DecisionLink>
				);
			})}
		</>
	);
}

function linkTitle(href: string) {
	const parsed = new URL(href, "https://example.invalid");
	// A full link to this OS reads like a relative one.
	const url = /(?:^|\.)os\.[^.]+\.[^.]+$/.test(parsed.hostname)
		? new URL(`${parsed.pathname}${parsed.search}`, "https://example.invalid")
		: parsed;
	if (
		url.pathname.startsWith("/workspace/") &&
		url.searchParams.get("workpiece")?.startsWith("output:")
	)
		return OS_COPY.feedDeckVisual.workspaceDocument;
	if (url.pathname.startsWith("/outputs/"))
		return OS_COPY.feedDeckVisual.document;
	if (url.pathname.startsWith("/work/"))
		return OS_COPY.feedDeckVisual.workRecord;
	return url.hostname === "example.invalid"
		? OS_COPY.feedDeckVisual.source
		: OS_COPY.feedDeckVisual.openSite(url.hostname.replace(/^www\./, ""));
}

export function DecisionProposalHeading({ title }: { title: string }) {
	return (
		<>
			{title.split(/(https?:\/\/[^\s<>]+)/g).map((part, index) => {
				if (!/^https?:\/\//.test(part)) return part;
				const resolved = resolveChatMarkdownHref(part);
				return resolved ? (
					<Badge
						key={index}
						variant="secondary"
						className="h-auto max-w-full [overflow-wrap:anywhere]"
					>
						<Link
							href={resolved.href}
							variant="plain"
							{...(resolved.external
								? { target: "_blank", rel: "noopener noreferrer" }
								: {})}
						>
							{OS_COPY.feedDeckVisual.linkedPage}
						</Link>
					</Badge>
				) : (
					OS_COPY.feedDeckVisual.linkedPage
				);
			})}
		</>
	);
}

/** Keep source identifiers available without repeating a message in monospace. */
export function decisionIdentifiers(source: string): string[] {
	return [
		...new Set(
			source.match(
				/[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{7,40}\b/gi,
			) ?? [],
		),
	].slice(0, 3);
}
