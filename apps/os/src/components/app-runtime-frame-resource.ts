import { withAppRuntimeFormatting } from "@/lib/app-runtime-formatting";
import {
	readAppRuntimeTheme,
	withAppRuntimeTheme,
} from "@/lib/app-runtime-theme";

/** An app starts or ends a full-screen show, such as a slide presentation. */
export const APP_RUNTIME_PRESENT_METHOD = "tedix/present";

/** No network, no nested frames; `data:` permits inline importmap ES modules only. */
const APP_CSP = {
	connectDomains: [],
	resourceDomains: ["data:"],
	frameDomains: [],
	baseUriDomains: [],
};

export function appRuntimeResourceReady(
	html: string,
	colorMode?: "light" | "dark",
) {
	return {
		jsonrpc: "2.0",
		method: "ui/notifications/sandbox-resource-ready",
		params: {
			html: withAppRuntimeTheme(
				withAppRuntimeFormatting(html),
				readAppRuntimeTheme(document.documentElement, colorMode),
			),
			csp: APP_CSP,
		},
	};
}

export function postToAppRuntimeProxy(
	iframe: HTMLIFrameElement | null | undefined,
	data: unknown,
) {
	iframe?.contentWindow?.postMessage(data, window.location.origin);
}
