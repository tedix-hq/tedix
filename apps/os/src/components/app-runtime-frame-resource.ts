import { withAppRuntimeFormatting } from "@/lib/app-runtime-formatting";
import {
	type AppRuntimeTheme,
	withAppRuntimeTheme,
} from "@/lib/app-runtime-theme";

export const APP_RUNTIME_PROXY_READY_METHOD =
	"ui/notifications/sandbox-proxy-ready";

/** An app starts or ends a full-screen show, such as a slide presentation. */
export const APP_RUNTIME_PRESENT_METHOD = "tedix/present";

type JsonRpcMessage = {
	jsonrpc?: string;
	id?: number | string;
	method?: string;
	params?: unknown;
};

export function readAppRuntimeProxyMessage(
	event: MessageEvent<unknown>,
	source: Window | null,
	origin: string,
): JsonRpcMessage | undefined {
	// Only the proxy document we created may speak to this frame.
	if (event.source !== source || event.origin !== origin) return;
	const data = event.data as JsonRpcMessage | null;
	if (!data || typeof data !== "object" || data.jsonrpc !== "2.0") return;
	return data;
}

/** No network, no nested frames; `data:` permits inline importmap ES modules only. */
const APP_CSP = {
	connectDomains: [],
	resourceDomains: ["data:"],
	frameDomains: [],
	baseUriDomains: [],
};

export function buildAppRuntimeResourceReady(
	html: string,
	preferences: Parameters<typeof withAppRuntimeFormatting>[1],
	theme: AppRuntimeTheme,
) {
	return {
		jsonrpc: "2.0",
		method: "ui/notifications/sandbox-resource-ready",
		params: {
			html: withAppRuntimeTheme(
				withAppRuntimeFormatting(html, preferences),
				theme,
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
