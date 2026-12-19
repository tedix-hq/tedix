import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { LoadingArea } from "./loading-area";

const StagedPreview = lazy(async () => ({
	default: (await import("./workspace-chat-staged-preview"))
		.WorkspaceChatStagedPreview,
}));

export function useWorkspaceChatPreview({
	workspaceId,
	conversationId,
	turns,
	client,
	enabled,
	ready,
	target,
	onPreviewChange,
}: {
	workspaceId: string;
	conversationId: string | null;
	turns: readonly ChatTurn[];
	client: WorkspaceChatClient | null;
	enabled: boolean;
	ready: boolean;
	target?: HTMLElement | null;
	onPreviewChange?: (close: (() => void) | null) => void;
}) {
	const [selection, setSelection] = useState<{
		workspaceId: string;
		conversationId: string;
		approvalId: string;
	} | null>(null);
	const trigger = useRef<HTMLElement | null>(null);
	const closePreview = useCallback(() => {
		setSelection(null);
		const element = trigger.current;
		trigger.current = null;
		if (element)
			requestAnimationFrame(() => element.focus({ preventScroll: true }));
	}, []);
	const approval =
		enabled &&
		selection?.workspaceId === workspaceId &&
		selection.conversationId === conversationId
			? turns
					.flatMap((turn) => turn.approvals)
					.find(
						(approval) =>
							approval.approvalId === selection.approvalId &&
							approval.decision === null,
					)
			: undefined;
	const open = Boolean(approval && client);
	useLayoutEffect(() => {
		if (!open || !target) return;
		onPreviewChange?.(closePreview);
		return () => onPreviewChange?.(null);
	}, [closePreview, onPreviewChange, open, target]);
	useEffect(() => {
		if (!open) closePreview();
	}, [closePreview, open]);

	const onPreview =
		enabled && client?.readStaged && conversationId
			? (approvalId: string) => {
					trigger.current =
						document.activeElement instanceof HTMLElement
							? document.activeElement
							: null;
					setSelection({ workspaceId, conversationId, approvalId });
				}
			: undefined;
	if (!approval || !client) return { onPreview, preview: null };

	const content = (
		<Suspense fallback={<LoadingArea label="Loading staged output preview" />}>
			<StagedPreview
				key={approval.approvalId}
				approval={approval}
				client={client}
				ready={ready}
				onClose={closePreview}
			/>
		</Suspense>
	);
	return {
		onPreview,
		preview: target ? (
			createPortal(content, target)
		) : (
			<div className="workspace-chat-preview-overlay absolute inset-0 z-10">
				{content}
			</div>
		),
	};
}
