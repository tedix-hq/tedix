import { escapeHtml } from "@tedix/chat-transport/escape-html";
import { publicPageStyles } from "@tedix/design-tokens/public-page";

/**
 * Minimal branded page served by the CLI's local loopback listeners. These
 * render for a second or two in the operator's browser between the hosted auth
 * surfaces and the terminal, using the shared Tedix public design tokens.
 */
export function renderLoopbackPage(options: {
	title: string;
	heading: string;
	body: string;
	tone?: "ok" | "error";
}): string {
	const tone = options.tone ?? "ok";
	const markColor =
		tone === "ok" ? "var(--color-brand-600)" : "var(--color-danger)";
	const markGlyph = tone === "ok" ? "✓" : "✕";
	const styles = publicPageStyles(`
body {
	display: grid;
	place-content: center;
	justify-items: center;
	gap: 14px;
	min-height: 100dvh;
	padding: 24px;
	text-align: center;
}
.mark {
	display: grid;
	place-items: center;
	width: 44px;
	height: 44px;
	border-radius: 50%;
	background: color-mix(in srgb, ${markColor} 18%, transparent);
	color: ${markColor};
	font-size: 22px;
	font-weight: 700;
}
.eyebrow {
	margin: 0;
	color: var(--color-text-secondary);
	font-size: 11px;
	font-weight: 600;
	letter-spacing: 0.14em;
}
h1 { margin: 0; font-size: 22px; font-weight: 650; letter-spacing: -0.2px; }
p { margin: 0; max-width: 42ch; color: var(--color-text-secondary); font-size: 14px; line-height: 1.5; }
`);
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options.title)}</title>
<style>${styles}</style>
</head>
<body>
<div class="mark" aria-hidden="true">${markGlyph}</div>
<p class="eyebrow">TEDIX CLI</p>
<h1>${escapeHtml(options.heading)}</h1>
<p>${escapeHtml(options.body)}</p>
</body>
</html>`;
}
