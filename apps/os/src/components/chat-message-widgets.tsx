import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import { lazy, Suspense } from "react";
import { LoadingArea } from "@/components/loading-area";
import { chatWidgetTargetsFromMetadata } from "@/lib/chat-widget-targets";

const WidgetFrame = lazy(() =>
	import("@/components/widget-frame").then((module) => ({
		default: module.WidgetFrame,
	})),
);

/** MCP Apps returned with a durable assistant turn, rendered in Kumo chat chrome. */
export function ChatMessageWidgets({
	message,
	onFollowUp,
}: {
	message: HomeMessage;
	onFollowUp?: (message: string) => void;
}) {
	if (message.role !== "assistant") return null;
	const targets = chatWidgetTargetsFromMetadata(message.metadata);
	if (targets.length === 0) return null;

	return (
		<>
			{targets.map((target) => (
				<li
					key={target.resourceUri}
					data-slot="mcp-app-widget"
					className="flex min-w-0 max-w-full justify-start overflow-hidden"
				>
					<div className="min-w-0 max-w-full flex-1 overflow-hidden">
						<Suspense fallback={<LoadingArea />}>
							<WidgetFrame
								appSlug={target.appSlug}
								resourceUri={target.resourceUri}
								title={`${target.appSlug} app`}
								toolInput={target.toolInput}
								toolResult={target.toolResult}
								onFollowUp={onFollowUp}
							/>
						</Suspense>
					</div>
				</li>
			))}
		</>
	);
}
