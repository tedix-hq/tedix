import {
	HOME_CONNECTION_BINDING_META,
	homeConnectionBinding,
} from "../home-connection-binding";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import type { OpenAiWidgetMeta } from "../types";
import type { WidgetResourceUris } from "./widget-resource";

/** Build the tool's widget metadata for both Apps SDK and MCP Apps hosts. */
export function buildToolMeta(
	tool: AppTool,
	resourceUris: WidgetResourceUris,
): OpenAiWidgetMeta {
	const invocationStatus = (tool.invocationStatus ??
		(tool.config as Record<string, unknown> | null)?.invocationStatus) as {
		invoking?: string;
		invoked?: string;
	} | null;
	const fileParams = (tool.fileParams ??
		(tool.config as Record<string, unknown> | null)?.fileParams) as
		| string[]
		| null;

	const meta =
		tool.meta && typeof tool.meta === "object" && !Array.isArray(tool.meta)
			? tool.meta
			: {};
	const ui = meta.ui;
	const configuredVisibility =
		ui && typeof ui === "object" && "visibility" in ui ? ui.visibility : null;
	const widgetAccessible = tool.widgetAccessible ?? true;
	// An explicit MCP Apps audience takes precedence over the accessibility default.
	let visibility: ("model" | "app")[] = widgetAccessible
		? ["model", "app"]
		: ["model"];
	if (
		Array.isArray(configuredVisibility) &&
		configuredVisibility.length === 1
	) {
		const audience = configuredVisibility[0];
		if (audience === "model" || audience === "app") visibility = [audience];
	}

	const connectionBinding = homeConnectionBinding(tool.config);
	const { [HOME_CONNECTION_BINDING_META]: _storedBinding, ...storedMeta } =
		meta;
	return {
		...storedMeta,
		...(connectionBinding
			? { [HOME_CONNECTION_BINDING_META]: connectionBinding }
			: {}),
		"openai/outputTemplate": resourceUris.appsSdk,
		"openai/widgetAccessible": widgetAccessible,
		...(tool.visibility && {
			"openai/visibility": tool.visibility as "public" | "private",
		}),
		...(invocationStatus?.invoking && {
			"openai/toolInvocation/invoking": invocationStatus.invoking,
		}),
		...(invocationStatus?.invoked && {
			"openai/toolInvocation/invoked": invocationStatus.invoked,
		}),
		...(fileParams?.length && {
			"openai/fileParams": fileParams,
		}),
		"openai/resultCanProduceWidget": true,
		ui: {
			resourceUri: resourceUris.mcpApp,
			visibility,
		},
		"com.tedix/hasWidget": true,
		"com.tedix/widgetDescription":
			tool.widgetDescription ?? tool.description ?? `Widget for ${tool.toolId}`,
		...(tool.widgetKey && { "com.tedix/widgetKey": tool.widgetKey }),
		"com.tedix/toolTypeId": tool.toolTypeId ?? "unknown",
	};
}
