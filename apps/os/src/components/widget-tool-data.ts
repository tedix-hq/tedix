import { isRecord } from "@tedix/api-contract/utils/is-record";

const escapeEmbeddedJson = (value: unknown) =>
	JSON.stringify(value)
		.replaceAll("&", "\\u0026")
		.replaceAll("<", "\\u003c")
		.replaceAll(">", "\\u003e")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");

/**
 * Give Tedix-owned widgets the same durable result through their existing
 * embedded hydration seam. AppFrame still receives the canonical MCP Apps
 * toolResult, but a slow guest bridge must not leave a reloaded widget on its
 * loading skeleton forever.
 */
export function embedWidgetToolData(html: string, toolResult: unknown): string {
	if (!isRecord(toolResult)) return html;
	// The seam's contract (readEmbeddedData in apps/mcp-ui) is the tool's
	// structuredContent, not the whole MCP result envelope. Embedding the
	// envelope shadows the guest bridge's correct data and every $state path
	// resolves undefined — the gadget-preview path shipped exactly that.
	const dataRecord = Object.hasOwn(toolResult, "structuredContent")
		? toolResult.structuredContent
		: toolResult;
	// ui.create_view returns a transient layoutSpec beside its data. The
	// resources/read fallback is intentionally generic, so native OS must swap
	// its loading placeholder for this bounded runtime spec before hydration.
	if (isRecord(dataRecord) && isRecord(dataRecord.layoutSpec)) {
		const layoutSpec = escapeEmbeddedJson(dataRecord.layoutSpec);
		const withRuntimeSpec = html.replace(
			/(<script\b[^>]*\bid=["']tedix-layout-spec["'][^>]*>)([\s\S]*?)(<\/script>)/i,
			(_full, open: string, _source: string, close: string) =>
				`${open}${layoutSpec}${close}`,
		);
		if (withRuntimeSpec !== html) {
			html = withRuntimeSpec;
		} else {
			const specScript = `<script id="tedix-layout-spec" type="application/json">${layoutSpec}</script>`;
			const head = /<head[^>]*>/i.exec(html);
			html = head
				? `${html.slice(0, head.index + head[0].length)}${specScript}${html.slice(head.index + head[0].length)}`
				: `${specScript}${html}`;
		}
	}
	const collectionKeys = Object.entries(
		Array.isArray(dataRecord)
			? { value: dataRecord }
			: isRecord(dataRecord)
				? dataRecord
				: {},
	)
		.filter(([, value]) => Array.isArray(value))
		.map(([key]) => key);
	if (collectionKeys.length === 1) {
		const statePath = `/${collectionKeys[0]!.replaceAll("~", "~0").replaceAll("/", "~1")}`;
		html = html.replace(
			/(<script\b[^>]*\bid=["']tedix-layout-spec["'][^>]*>)([\s\S]*?)(<\/script>)/i,
			(full, open: string, source: string, close: string) => {
				try {
					const spec = JSON.parse(source) as { elements?: unknown };
					if (!isRecord(spec.elements)) return full;
					let changed = false;
					for (const element of Object.values(spec.elements)) {
						if (!isRecord(element) || element.type !== "DataTable") continue;
						const props = isRecord(element.props) ? element.props : null;
						const data = isRecord(props?.data) ? props.data : null;
						if (data?.$state !== "/") continue;
						data.$state = statePath;
						changed = true;
					}
					return changed ? `${open}${JSON.stringify(spec)}${close}` : full;
				} catch {
					return full;
				}
			},
		);
	}
	const json = escapeEmbeddedJson(dataRecord);
	const data = `<script id="tedix-tool-data" type="application/json">${json}</script>`;
	const head = /<head[^>]*>/i.exec(html);
	if (!head) return `${data}${html}`;
	const insertAt = head.index + head[0].length;
	return `${html.slice(0, insertAt)}${data}${html.slice(insertAt)}`;
}
