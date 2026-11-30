import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Link } from "@cloudflare/kumo/components/link";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/** Kumo LayerCard wrapping already-rendered HTML, as a `section` or `article`. */
export function renderCard(
	tag: "section" | "article",
	innerHtml: string,
): string {
	return renderToStaticMarkup(
		createElement(LayerCard, {
			render: createElement(tag),
			className: "release-card",
			dangerouslySetInnerHTML: { __html: innerHtml },
		} as never),
	);
}

/** Kumo Link, optionally marking the current page. */
export function renderLink(
	href: string,
	label: string,
	options: { className?: string; current?: boolean } = {},
): string {
	return renderToStaticMarkup(
		createElement(Link, {
			href,
			variant: "plain",
			className: options.className,
			"aria-current": options.current ? "page" : undefined,
			children: label,
		}),
	);
}
