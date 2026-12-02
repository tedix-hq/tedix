import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	WIDGET_HOST_BRAND_CONTEXT,
	type WidgetHostBrand,
} from "@tedix/design-tokens/widget";

const BRAND_PROPERTIES = [
	["primary", "--primary", "color"],
	["primaryForeground", "--primary-foreground", "color"],
	["radius", "--widget-host-radius", "border-radius"],
	["font", "--font-sans", "font-family"],
] as const satisfies readonly [keyof WidgetHostBrand, string, string][];

/** Apply an OS brand snapshot; other MCP hosts keep the widget stylesheet. */
export function applyWidgetHostBrand(
	context: Record<string, unknown>,
	root = document.documentElement,
): void {
	if (!Object.hasOwn(context, WIDGET_HOST_BRAND_CONTEXT)) return;
	const brand = context[WIDGET_HOST_BRAND_CONTEXT];
	for (const [key, property, cssProperty] of BRAND_PROPERTIES) {
		const value = isRecord(brand) ? brand[key] : undefined;
		if (
			typeof value === "string" &&
			value.trim() &&
			CSS.supports(cssProperty, value)
		) {
			root.style.setProperty(property, value);
		} else {
			root.style.removeProperty(property);
		}
	}
	root.toggleAttribute(
		"data-widget-host-radius",
		root.style.getPropertyValue("--widget-host-radius") !== "",
	);
}

export function clearWidgetHostBrand(context: Record<string, unknown>): void {
	if (Object.hasOwn(context, WIDGET_HOST_BRAND_CONTEXT)) {
		applyWidgetHostBrand({ [WIDGET_HOST_BRAND_CONTEXT]: null });
	}
}
