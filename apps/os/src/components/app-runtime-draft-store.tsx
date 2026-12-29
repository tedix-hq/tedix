import { createContext, useContext, useMemo, type ReactNode } from "react";
import { FileDrafts } from "@/lib/file-draft-storage";

const Drafts = createContext<FileDrafts | null>(null);

/** Unsaved file edits of the open workspace; the Mac app also keeps a copy. */
export function AppRuntimeDraftProvider({
	children,
	scope = "current",
}: {
	children: ReactNode;
	scope?: string;
}) {
	const drafts = useMemo(() => new FileDrafts(), [scope]);
	return <Drafts.Provider value={drafts}>{children}</Drafts.Provider>;
}

export function useAppRuntimeDrafts() {
	return useContext(Drafts);
}
