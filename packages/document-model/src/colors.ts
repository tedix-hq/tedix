import {
	documentColorCss,
	documentColorName,
} from "@tedix/api-contract/utils/os-document-colors";
import { getStyleProperty, isValidCSSStyleValue } from "@tiptap/core";
import { Color } from "@tiptap/extension-color";
import { Highlight } from "@tiptap/extension-highlight";

// The API builds the same schema and knows no browser types of its own.
type StyledElement = Parameters<typeof getStyleProperty>[0];

function colorAttribute(kind: "text" | "highlight") {
	const property = kind === "text" ? "color" : "background-color";
	return {
		default: null,
		parseHTML: (element: StyledElement) => {
			const color =
				element.getAttribute("data-color") ||
				getStyleProperty(element, property) ||
				element.style.getPropertyValue(property);
			return color ? documentColorName(color, kind) : null;
		},
		renderHTML: (attributes: Record<string, unknown>) => {
			const color = documentColorCss(attributes.color, kind);
			if (!isValidCSSStyleValue(color)) return {};
			return {
				"data-color": attributes.color,
				style: `${property}: ${color}${kind === "highlight" ? "; color: inherit" : ""}`,
			};
		},
	};
}

export const DocumentColor = Color.extend({
	addGlobalAttributes() {
		return [
			{
				types: this.options.types,
				attributes: { color: colorAttribute("text") },
			},
		];
	},
});

export const DocumentHighlight = Highlight.extend({
	addAttributes() {
		return { color: colorAttribute("highlight") };
	},
}).configure({ multicolor: true });
