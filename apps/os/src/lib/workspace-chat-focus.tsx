import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import {
	createContext,
	type ReactNode,
	useContext,
	useState,
	useSyncExternalStore,
} from "react";
import type { AppRuntimeFocus } from "./app-runtime-protocol";

function createFocusStore() {
	let focus: WorkspaceChatFocus | null = null;
	const listeners = new Set<() => void>();
	const set = (next: WorkspaceChatFocus | null) => {
		focus = next;
		for (const listener of listeners) listener();
	};
	return {
		read: () => focus,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		report(appId: string, selection: AppRuntimeFocus | null) {
			if (selection) set({ ...selection, appId });
			else if (focus?.appId === appId) set(null);
		},
		clear(expected: WorkspaceChatFocus | null) {
			if (focus && focus === expected) set(null);
		},
	};
}

const FocusContext = createContext<{
	activeAppId?: string;
	store: ReturnType<typeof createFocusStore>;
} | null>(null);
const noFocus = () => null;
const noSubscription = () => () => {};

export function WorkspaceChatFocusProvider({
	activeAppId,
	children,
}: {
	activeAppId?: string;
	children: ReactNode;
}) {
	const [store] = useState(createFocusStore);
	return (
		<FocusContext.Provider value={{ activeAppId, store }}>
			{children}
		</FocusContext.Provider>
	);
}

export function useReportWorkspaceChatFocus(appId: string) {
	const context = useContext(FocusContext);
	return context?.activeAppId === appId
		? (focus: AppRuntimeFocus | null) => context.store.report(appId, focus)
		: undefined;
}

export function useWorkspaceChatFocus() {
	const store = useContext(FocusContext)?.store;
	const focus = useSyncExternalStore(
		store?.subscribe ?? noSubscription,
		store?.read ?? noFocus,
		noFocus,
	);
	return { focus, read: store?.read ?? noFocus, clear: store?.clear };
}
