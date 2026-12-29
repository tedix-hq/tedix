import { AGENTS_ENTRY } from "@tedix/api-contract/schemas/app-entries";
import { lazy, Suspense, useState } from "react";
import { ChatConversations } from "@/components/chat-conversations-view";
import { KumoTabs } from "@/components/kumo/tabs";
import { LoadingArea } from "@/components/loading-area";
import { AgentsConfigSchema } from "@tedix/api-contract/schemas/os-session-apps";
import { defaultSessionsApp, useWorkApps } from "@/lib/use-work-apps";

const WorkspaceAppRenderer = lazy(() =>
	import("@/components/workspace-app-renderer").then((module) => ({
		default: module.WorkspaceAppRenderer,
	})),
);

export function DesktopChat() {
	const { apps, pending } = useWorkApps(false);
	const [showSessions, setShowSessions] = useState(false);
	const installed = apps.find(
		(app) =>
			app.manifest.entry === AGENTS_ENTRY &&
			AgentsConfigSchema.safeParse(app.manifest.config).success,
	);
	const sessionsOpen = showSessions && !pending;
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{!pending ? (
				<div className="shrink-0 px-3">
					<KumoTabs
						aria-label="Chat views"
						variant="underline"
						value={sessionsOpen ? "sessions" : "conversations"}
						onValueChange={(value) => setShowSessions(value === "sessions")}
						tabs={[
							{ value: "conversations", label: "Chats" },
							{ value: "sessions", label: "Sessions" },
						]}
					/>
				</div>
			) : null}
			<div className={sessionsOpen ? "hidden" : "flex min-h-0 flex-1"}>
				<ChatConversations />
			</div>
			{sessionsOpen ? (
				<div className="flex min-h-0 flex-1 flex-col">
					<Suspense fallback={<LoadingArea />}>
						<WorkspaceAppRenderer
							key={installed?.gadget.id}
							manifest={installed?.manifest ?? defaultSessionsApp}
							workspaceId={installed?.gadget.workspaceId}
							sessionControls
						/>
					</Suspense>
				</div>
			) : null}
		</div>
	);
}
