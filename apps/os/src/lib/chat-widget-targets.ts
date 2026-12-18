import {
	type GadgetWidgetTarget,
	widgetTargetFromResourceUri,
} from "@/lib/gadget-widget-target";
import { isRecord } from "@tedix/api-contract/utils/is-record";

export type ChatWidgetTarget = GadgetWidgetTarget & {
	toolInput?: Record<string, unknown>;
	toolResult?: Record<string, unknown>;
};

/** A transcript turn may surface a small, intentional stack of MCP Apps. */
const MAX_CHAT_WIDGETS_PER_MESSAGE = 3;

const MAX_METADATA_DEPTH = 6;

/**
 * Locate MCP Apps resource references in durable assistant-message metadata.
 *
 * The kernel does not retain every transient tool-progress payload, so the
 * transcript only trusts a resource URI explicitly carried into durable
 * metadata. URI validation is shared with the canvas gadget host and the walk
 * is bounded to keep arbitrary response metadata from expanding the render.
 */
export function chatWidgetTargetsFromMetadata(
	metadata: unknown,
): ChatWidgetTarget[] {
	const targets: ChatWidgetTarget[] = [];
	const seenObjects = new WeakSet<object>();
	const seenUris = new Set<string>();

	const visit = (
		value: unknown,
		depth: number,
		inheritedProducer?: string,
	): void => {
		if (
			depth > MAX_METADATA_DEPTH ||
			targets.length >= MAX_CHAT_WIDGETS_PER_MESSAGE
		) {
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) visit(item, depth + 1, inheritedProducer);
			return;
		}
		if (!isRecord(value)) return;
		if (seenObjects.has(value)) return;
		seenObjects.add(value);

		// The kernel's producer stamp constrains the whole subtree, including
		// tool input and result data. Older metadata may have no stamp.
		const producer =
			inheritedProducer ??
			(typeof value.producedByAppSlug === "string" && value.producedByAppSlug
				? value.producedByAppSlug
				: undefined);
		const target = widgetTargetFromResourceUri(value.resourceUri);
		if (target && producer && producer !== target.appSlug) {
			// Do not rediscover the rejected target inside its own toolResult.
			return;
		}
		if (target && !seenUris.has(target.resourceUri)) {
			seenUris.add(target.resourceUri);
			targets.push({
				...target,
				...(isRecord(value.toolInput) ? { toolInput: value.toolInput } : {}),
				...(isRecord(value.toolResult) ? { toolResult: value.toolResult } : {}),
			});
		}

		for (const nested of Object.values(value))
			visit(nested, depth + 1, producer);
	};

	visit(metadata, 0);
	return targets;
}
