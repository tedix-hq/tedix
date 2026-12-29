import {
	AgentStateBadge,
	hasRowActions,
	SessionActivity,
	SessionIdentity,
	SessionOwner,
	SessionRowActions,
	type Inspect,
} from "@/components/agent-session-cells";
import {
	describeSession,
	type AgentSession,
} from "@/components/agent-session-labels";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import { Computer } from "@/lib/this-computer";
import { cn } from "@/lib/utils";

/** Only the two states that ask for a glance get colour; the rest stay neutral. */
const ROW_TINT: Partial<Record<AgentSession["effectiveState"], string>> = {
	needs_you: "bg-kumo-warning-tint",
	done: "bg-kumo-success-tint",
};

const NO_SESSIONS_HELP = `In the Tedix app, open Settings → This ${Computer} → Advanced. Switch on “Show my sessions in Tedix” for your project, then start a new session with the Tedix plugin enabled.`;

export function AgentSessionsTable({
	rows,
	isLoading,
	filtered,
	projectNames,
	sessionControls,
	now,
	onInspect,
}: {
	rows: AgentSession[];
	isLoading: boolean;
	filtered: boolean;
	projectNames: ReadonlyMap<string, string>;
	sessionControls?: boolean;
	now: Date;
	onInspect: (inspect: Inspect) => void;
}) {
	const columns: TableColumn<AgentSession>[] = [
		{
			header: "Session",
			width: "30%",
			accessor: (session) => (
				<SessionIdentity
					session={session}
					view={describeSession(session, projectNames, sessionControls)}
					sessionControls={sessionControls}
					onInspect={onInspect}
				/>
			),
		},
		{
			header: "Status",
			width: "9rem",
			accessor: (session) => (
				<AgentStateBadge
					state={session.effectiveState}
					lastSeenAt={session.lastEventAt}
					host={session.host}
					now={now}
				/>
			),
		},
		{
			header: "Owner",
			width: "17%",
			accessor: (session) => (
				<SessionOwner
					session={session}
					view={describeSession(session, projectNames, sessionControls)}
				/>
			),
		},
		{
			header: "Last activity",
			accessor: (session) => (
				<SessionActivity
					session={session}
					view={describeSession(session, projectNames, sessionControls)}
					now={now}
				/>
			),
		},
	];

	return (
		<DataTable
			data={rows}
			columns={columns}
			rowKey="id"
			scrollLabel="Sessions"
			tableClassName="table-fixed"
			isLoading={isLoading}
			rowClassName={(session) => cn(ROW_TINT[session.effectiveState])}
			emptyTitle={
				filtered ? "No matching sessions" : "No agent sessions reporting"
			}
			emptyMessage={
				filtered
					? "Clear the search or filters to see more sessions."
					: NO_SESSIONS_HELP
			}
			rowActions={(session) =>
				hasRowActions(session) ? (
					<SessionRowActions
						session={session}
						sessionControls={sessionControls}
						onInspect={onInspect}
					/>
				) : null
			}
			rowActionsLabel={(session) =>
				`More actions for ${describeSession(session, projectNames, sessionControls).title}`
			}
			collectionLabel="Sessions"
			collectionItem={(session) => {
				const view = describeSession(session, projectNames, sessionControls);
				return (
					<li
						data-agent-state={session.effectiveState}
						className={cn(
							"flex items-start gap-2 p-3",
							ROW_TINT[session.effectiveState],
						)}
					>
						<div className="grid min-w-0 flex-1 gap-2">
							<SessionIdentity
								session={session}
								view={view}
								sessionControls={sessionControls}
								onInspect={onInspect}
							/>
							<div className="flex min-w-0 flex-wrap items-center gap-2">
								<AgentStateBadge
									state={session.effectiveState}
									lastSeenAt={session.lastEventAt}
									host={session.host}
									now={now}
								/>
								<SessionOwner session={session} view={view} />
							</div>
							<SessionActivity session={session} view={view} now={now} />
						</div>
						{hasRowActions(session) ? (
							<RowActionsMenu label={`More actions for ${view.title}`}>
								<SessionRowActions
									session={session}
									sessionControls={sessionControls}
									onInspect={onInspect}
								/>
							</RowActionsMenu>
						) : null}
					</li>
				);
			}}
		/>
	);
}
