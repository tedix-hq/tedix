import { LinkButton } from "@cloudflare/kumo/components/button";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

export function renderDownloadLink(
	href: string,
	label: string,
	variant: "primary" | "secondary" = "primary",
): string {
	return renderToStaticMarkup(
		createElement(LinkButton, {
			href,
			variant,
			size: "lg",
			children: label,
		}),
	);
}
