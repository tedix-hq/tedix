import { type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";
import { OsTopbarBreadcrumbsTargetContext } from "./os-topbar-actions-context";
import { ChatReadingContext } from "./chat-reading-context";

/** Outside the Chat route, a workspace keeps its own header. */
export function ChatTopbar({ children }: { children: ReactNode }) {
	const target = useContext(OsTopbarBreadcrumbsTargetContext);
	const reading = useContext(ChatReadingContext);
	return target && reading ? createPortal(children, target) : children;
}
