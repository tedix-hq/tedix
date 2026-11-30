import { LinkButton } from "@cloudflare/kumo/components/button";
import { createElement, type CSSProperties } from "react";
import { renderToStaticMarkup } from "react-dom/server";

export function renderDownloadLink(href: string, label: string): string {
	return renderToStaticMarkup(
		createElement(LinkButton, {
			href,
			variant: "primary",
			size: "lg",
			style: {
				"--kumo-button-emphasis-bg": "var(--public-action)",
				"--kumo-button-emphasis-ring": "var(--public-action)",
				"--kumo-button-emphasis-gradient-start": "var(--public-action)",
				"--kumo-button-emphasis-gradient-end": "var(--public-action)",
			} as CSSProperties,
			children: label,
		}),
	);
}
