import type { ApprovalInput } from "@/lib/approval-inputs";

export type HistoryFilter = "all" | "approvals" | "actions" | "automatic";

export type Tone = "success" | "secondary" | "error" | "warning" | "outline";

export type HistoryEntry = {
	key: string;
	filter: Exclude<HistoryFilter, "all">;
	status: { label: string; tone: Tone };
	title: string;
	/** Who asked or acted, in words. */
	who: string | null;
	/** The app the action touched. */
	where: string | null;
	/** How it was decided, when that is not obvious from the status. */
	how: string | null;
	/** What the request would send or change, input by input. */
	inputs?: ApprovalInput[];
	at: string;
	/** Who or which rule decided it, such as "Approved by Ada". */
	decidedBy?: string;
	href: { label: string; to: string } | null;
	/** An approved call the platform failed to run; an owner may try it once more. */
	retry?: { approvalId: string };
	/** A queued, failed or cut-off approved call an owner may clear from the list. */
	dismiss?: { approvalId: string; label?: "Stop" };
	needsAttention?: boolean;
};
