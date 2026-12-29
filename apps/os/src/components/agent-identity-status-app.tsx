import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useContext, useState } from "react";
import type * as z from "zod";
import type { ExternalAgentPrincipalStatusSchema } from "@tedix/api-contract/schemas/external-agent-identity";
import {
	AgentDetailsSheet,
	AgentDisableDialog,
	AgentWorkPermissionsDialog,
	type ConnectedAgent,
	workGrantSummary,
} from "@/components/connected-agent-dialogs";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { DataTable, type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	DropdownMenuItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { SettingsSection } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import {
	externalAgentPrincipalStatusPagesQueryOptions,
	setExternalAgentPrincipalStatusMutationOptions,
	workExternalPrincipalsQueryOptions,
} from "@/lib/query-options/admin";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

type Status = z.infer<typeof ExternalAgentPrincipalStatusSchema>;

const CHANGES = {
	suspended: {
		label: "Suspend",
		pending: "Suspending…",
		description:
			"The agent stops working and its open sessions end. You can reactivate it later.",
	},
	retired: {
		label: "Retire",
		pending: "Retiring…",
		description:
			"Use this when the agent is no longer in use. Its open sessions end and its history stays visible. You can reactivate it later.",
	},
	active: {
		label: "Reactivate",
		pending: "Reactivating…",
		description:
			"The agent can start new sessions again with the permissions it had before.",
	},
} as const satisfies Record<
	Status,
	{ label: string; pending: string; description: string }
>;

const STATUS_LABEL: Record<Status, string> = {
	active: "Active",
	suspended: "Suspended",
	retired: "Retired",
};

type Row = ConnectedAgent & { status: Status; work: string | null };

/**
 * Connected agents as one list: each agent's status and Work permissions,
 * with a '⋯' menu for details, Work permissions, suspend, retire, reactivate
 * and disable. An agent session sees only the verification fixtures and the
 * status changes; the other menu items need an owner or admin.
 */
export function AgentIdentityStatusApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const context = useOsOperationalContext();
	const identity = useContext(OsIdentityContext);
	const agentSession = identity?.agentSession === true;
	// The OS Worker gives an agent session only the verification fixtures.
	const authorized = agentSession
		? identity?.agentOrganizationId === organizationId
		: context.data?.organization.id === organizationId &&
			["owner", "admin"].includes(context.data.authority.role ?? "");
	const canManage = authorized && !agentSession;
	const principals = useInfiniteQuery({
		...externalAgentPrincipalStatusPagesQueryOptions(organizationId),
		enabled: authorized,
	});
	const grants = useQuery({
		...workExternalPrincipalsQueryOptions(organizationId),
		enabled: canManage,
	});
	const projects = useQuery({
		...projectListQueryOptions(100),
		enabled: canManage,
	});
	const cache = useQueryClient();
	const [pending, setPending] = useState<{
		id: string;
		name: string;
		status: Status;
	} | null>(null);
	const [details, setDetails] = useState<Row | null>(null);
	const [editing, setEditing] = useState<Row | null>(null);
	const [disabling, setDisabling] = useState<Row | null>(null);
	const change = useMutation({
		...setExternalAgentPrincipalStatusMutationOptions(),
		onSuccess: async () => {
			setPending(null);
			await cache.invalidateQueries({
				queryKey: osQuery.externalAgentIdentity.key(),
			});
		},
	});
	const contextPending = !agentSession && context.isPending;
	if (!authorized && !contextPending)
		return (
			<SettingsSection heading="Agents" aria-label="Agents">
				<Text as="p" tone="secondary">
					Only an organization owner or admin can see and manage connected
					agents.
				</Text>
			</SettingsSection>
		);
	const projectList = projects.data?.data ?? [];
	const permissionsReady = grants.isSuccess && projects.isSuccess;
	const grantsById = new Map(
		(grants.data ?? []).map((principal) => [principal.id, principal]),
	);
	const rows: Row[] = (principals.data?.pages ?? [])
		.flatMap((page) => page.items)
		.map((principal) => {
			const grant = grantsById.get(principal.id);
			return {
				...principal,
				workManagement: grant?.metadata.workManagement,
				work: canManage
					? permissionsReady
						? workGrantSummary(grant?.metadata.workManagement, projectList)
						: "—"
					: null,
			};
		});
	const confirm = pending ? CHANGES[pending.status] : null;
	const askChange = (row: Row, status: Status) => {
		change.reset();
		setPending({ id: row.id, name: row.displayName, status });
	};
	const menu = (row: Row) => {
		const changes: Status[] =
			row.status === "active" ? ["suspended", "retired"] : ["active"];
		return (
			<>
				{canManage ? (
					<>
						<DropdownMenuItem onClick={() => setDetails(row)}>
							Details and sessions
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={!permissionsReady}
							onClick={() => setEditing(row)}
						>
							Work permissions…
						</DropdownMenuItem>
						<DropdownMenuSeparator />
					</>
				) : null}
				{changes.map((status) => (
					<DropdownMenuItem
						key={status}
						variant={status === "active" ? "default" : "danger"}
						onClick={() => askChange(row, status)}
					>
						{CHANGES[status].label}
					</DropdownMenuItem>
				))}
				{canManage && row.status === "active" ? (
					<DropdownMenuItem variant="danger" onClick={() => setDisabling(row)}>
						Disable agent…
					</DropdownMenuItem>
				) : null}
			</>
		);
	};
	const statusBadge = (row: Row) => (
		<Badge variant={row.status === "active" ? "success" : "outline"}>
			{STATUS_LABEL[row.status]}
		</Badge>
	);
	const columns: TableColumn<Row>[] = [
		{
			header: "Agent",
			accessor: (row) => (
				<span className="grid min-w-0">
					<Text as="span" weight="medium" className="break-words">
						{row.displayName}
					</Text>
					<Text
						as="span"
						role="label"
						tone="mono-secondary"
						className="break-all"
					>
						{row.key}
					</Text>
				</span>
			),
		},
		{ header: "Status", accessor: statusBadge, width: "8rem" },
		...(canManage
			? [
					{
						header: "Work permissions",
						accessor: (row: Row) => (
							<Text as="span" tone="secondary">
								{row.work}
							</Text>
						),
					},
				]
			: []),
	];
	const actionsLabel = (row: Row) => `Actions for ${row.displayName}`;
	return (
		<SettingsSection
			heading="Agents"
			description="Agents that sign in to this organization with their own identity. Suspend one to stop it for now, retire one you no longer use, or reactivate either; both end its open sessions."
			aria-label="Agents"
		>
			{canManage && (grants.isError || projects.isError) && (
				<LoadError
					title="Work permissions could not be loaded"
					error={grants.error ?? projects.error}
					onRetry={() => {
						if (grants.isError) void grants.refetch();
						if (projects.isError) void projects.refetch();
					}}
				/>
			)}
			<DataTable
				data={rows}
				columns={columns}
				rowKey={(row) => row.id}
				scrollLabel="Agents"
				isLoading={contextPending || principals.isPending}
				loadingRows={3}
				error={
					principals.error
						? errorMessage(principals.error, "Agents could not be loaded.")
						: null
				}
				errorTitle="Agents could not be loaded"
				onRetry={() =>
					void (principals.isFetchNextPageError
						? principals.fetchNextPage()
						: principals.refetch())
				}
				emptyTitle="No connected agents"
				emptyMessage="Run tedix connect in a coding agent to connect it to this organization."
				rowActions={menu}
				rowActionsLabel={actionsLabel}
				collectionLabel="Agents"
				collectionItem={(row) => (
					<li className="flex min-w-0 items-start gap-3 py-3 ps-4 pe-2">
						<span className="grid min-w-0 flex-1 gap-1">
							<span className="flex min-w-0 flex-wrap items-center gap-2">
								<Text as="strong" weight="medium" className="break-words">
									{row.displayName}
								</Text>
								{statusBadge(row)}
							</span>
							<Text
								as="span"
								role="label"
								tone="mono-secondary"
								className="break-all"
							>
								{row.key}
							</Text>
							{row.work !== null ? (
								<Text as="span" role="label" tone="secondary">
									Work permissions: {row.work}
								</Text>
							) : null}
						</span>
						<RowActionsMenu label={actionsLabel(row)}>
							{menu(row)}
						</RowActionsMenu>
					</li>
				)}
			/>
			{principals.hasNextPage && !principals.isFetchNextPageError && (
				<div>
					<Button
						variant="secondary"
						disabled={principals.isFetching}
						onClick={() => void principals.fetchNextPage()}
					>
						{principals.isFetchingNextPage
							? "Loading agents…"
							: "Load more agents"}
					</Button>
				</div>
			)}
			{canManage ? (
				<>
					<AgentDetailsSheet
						organizationId={organizationId}
						agent={details}
						statusLabel={details ? STATUS_LABEL[details.status] : ""}
						workSummary={details?.work ?? null}
						canManage={canManage}
						onOpenChange={(open) => {
							if (!open) setDetails(null);
						}}
					/>
					<AgentWorkPermissionsDialog
						organizationId={organizationId}
						agent={editing}
						projects={projectList}
						onOpenChange={(open) => {
							if (!open) setEditing(null);
						}}
					/>
					<AgentDisableDialog
						organizationId={organizationId}
						agent={disabling}
						onOpenChange={(open) => {
							if (!open) setDisabling(null);
						}}
					/>
				</>
			) : null}
			<ConfirmDialog
				open={pending !== null}
				onOpenChange={(open) => {
					if (!open) {
						setPending(null);
						change.reset();
					}
				}}
				title={pending && confirm ? `${confirm.label} ${pending.name}?` : ""}
				description={confirm?.description ?? ""}
				confirmLabel={confirm?.label ?? ""}
				pendingLabel={confirm?.pending ?? ""}
				retryLabel="Try again"
				destructive={pending?.status !== "active"}
				isPending={change.isPending}
				error={change.error}
				onConfirm={() => {
					if (pending)
						change.mutate({
							organizationId,
							principalId: pending.id,
							status: pending.status,
						});
				}}
			/>
		</SettingsSection>
	);
}
