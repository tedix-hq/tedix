import { useState } from "react";
import { ChatConversations } from "@/components/chat-conversations-view";
import { KumoTabs } from "@/components/kumo/tabs";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import {
	AGENTS_ENTRY,
	AgentsConfigSchema,
} from "@tedix/api-contract/schemas/os-session-apps";
import { useWorkApps } from "@/lib/use-work-apps";

export function DesktopChat() {
	const { apps } = useWorkApps(false);
	const [showSessions, setShowSessions] = useState(false);
	const sessions = apps.find(
		(app) =>
			app.manifest.entry === AGENTS_ENTRY &&
			AgentsConfigSchema.safeParse(app.manifest.config).success,
	);
	const sessionsOpen = Boolean(showSessions && sessions);
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			{sessions ? (
				<div className="shrink-0 px-3">
					<KumoTabs
						aria-label="Chat views"
						variant="underline"
						value={sessionsOpen ? "sessions" : "conversations"}
						onValueChange={(value) => setShowSessions(value === "sessions")}
						tabs={[
							{ value: "conversations", label: "Conversations" },
							{ value: "sessions", label: "Sessions" },
						]}
					/>
				</div>
			) : null}
			<div className={sessionsOpen ? "hidden" : "flex min-h-0 flex-1"}>
				<ChatConversations />
			</div>
			{sessionsOpen && sessions ? (
				<div className="flex min-h-0 flex-1 flex-col">
					<WorkspaceAppRenderer
						key={sessions.gadget.id}
						manifest={sessions.manifest}
						workspaceId={sessions.gadget.workspaceId}
						sessionControls
					/>
				</div>
			) : null}
		</div>
	);
}
