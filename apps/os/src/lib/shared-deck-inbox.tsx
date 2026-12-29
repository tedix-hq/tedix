import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { followHiddenApprovals } from "@/lib/live-changes";
import { LIVE_QUERY_META } from "@/lib/live-meta";
import { usePollingVisible } from "@/lib/use-polling-visible";
import { createContext, useContext, useEffect, type ReactNode } from "react";
import {
	DecisionDeckConfigSchema,
	type DecisionDeckConfig,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { useDecisionInbox } from "@/lib/use-decision-inbox";
import { useWorkApps } from "@/lib/use-work-apps";

type DeckInbox = ReturnType<typeof useDecisionInbox>;

const SharedDeckInboxContext = createContext<{
	key: string;
	inbox: DeckInbox;
} | null>(null);

function DesktopMachineApprovalNotices() {
	const visible = usePollingVisible();
	const approvals = useQuery({
		...osQuery.tediApprovals.list.queryOptions({
			input: {
				actionType: HOME_MACHINE_WRITE_ACTION,
				status: "pending",
				decidableOnly: true,
			},
		}),
		meta: LIVE_QUERY_META,
		// Only in case a notice is lost while the window is hidden.
		refetchInterval: visible ? false : 5 * 60_000,
		refetchIntervalInBackground: true,
	});
	const { refetch } = approvals;
	// The shared change stream closes while the window is hidden, which is when
	// the desktop app has to notify about a request.
	useEffect(
		() => (visible ? undefined : followHiddenApprovals(() => void refetch())),
		[visible, refetch],
	);
	return approvals.data?.data.map((approval) => (
		<data
			hidden
			data-tedix-machine-approval
			key={approval.id}
			value={approval.id}
		/>
	));
}

/**
 * Reads the person's Decisions queue once for the whole screen. The sidebar
 * badge, the Work bar and the Decisions page then show the same cards and the
 * same count instead of each projecting the queue again.
 */
export function SharedDeckInboxProvider({ children }: { children: ReactNode }) {
	const { apps } = useWorkApps();
	const deck = apps.find((app) => app.role === "deck");
	const config = DecisionDeckConfigSchema.safeParse(deck?.manifest.config);
	const inbox = useDecisionInbox(config.success ? config.data : undefined);
	return (
		<SharedDeckInboxContext.Provider
			value={
				config.success ? { key: JSON.stringify(config.data), inbox } : null
			}
		>
			{config.success && !inbox.pending && !inbox.failed && inbox.count > 0 && (
				<data
					hidden
					data-tedix-waiting
					value={`${inbox.count}${inbox.more ? "+" : ""}`}
				/>
			)}
			{typeof navigator !== "undefined" &&
				navigator.userAgent.includes("TedixDesktop/") && (
					<DesktopMachineApprovalNotices />
				)}
			{children}
		</SharedDeckInboxContext.Provider>
	);
}

/**
 * The Decisions queue for a deck config. The installed deck's own queue comes
 * from the shared read; any other config (one project, a routed "all" view)
 * reads for itself.
 */
export function useDeckInbox(
	config?: DecisionDeckConfig,
	destination: "deck" | "all" = "deck",
): DeckInbox {
	const shared = useContext(SharedDeckInboxContext);
	const reuse =
		destination === "deck" &&
		!!config &&
		shared?.key === JSON.stringify(config);
	const own = useDecisionInbox(reuse ? undefined : config, destination);
	return reuse ? shared.inbox : own;
}
