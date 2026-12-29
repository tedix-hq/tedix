import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import type { ReactNode } from "react";
import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { type TableColumn } from "@/components/kumo/data-table";
import { RowActionsMenu } from "@/components/kumo/row-actions-menu";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
	DropdownMenuSeparator,
} from "@/components/kumo/dropdown-menu";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import { PlanEndedNotice } from "@/components/plan-ended-notice";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { TediAvatar } from "@/components/tedi-avatar";
import { TediLastActive } from "@/components/tedi-last-active";
import { TediStatusBadge } from "@/components/tedi-status-badge";
import { copyText } from "@/hooks/use-copy-text";
import { useOsFormattingPreferences } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { planHasEnded } from "@/lib/plan-ended";
import { runtimeEntitlementsQueryOptions } from "@/lib/query-options/tedis";
import { tediRoleLabel } from "@/lib/tedi-description";
import { useCanManageTedis } from "@/lib/tedi-permissions";

/**
 * One roster row on phones: a link into the tedi's page and its '⋯' menu. Everything it shows
 * comes from the roster read, so a page of rows renders at once.
 */
export function TediRow({
	tedi,
	selectRow,
}: {
	tedi: TediType;
	selectRow: ReactNode;
}) {
	useOsFormattingPreferences();
	const name = tedi.displayName ?? tedi.name;
	return (
		<li className="flex min-w-0 items-center">
			<span className="flex shrink-0 ps-3">{selectRow}</span>
			<Link
				variant="collection"
				href={tediHref(tedi)}
				className="flex min-h-16 w-full min-w-0 flex-1 items-start gap-3! py-3 ps-4 pe-2"
			>
				<TediAvatar tedi={tedi} />
				<span className="grid min-w-0 flex-1 gap-1">
					<span className="flex min-w-0 flex-wrap items-center gap-2">
						<Text
							as="strong"
							role="body"
							weight="medium"
							className="min-w-0 truncate"
						>
							{name}
						</Text>
						<TediStatusBadge status={tedi.status} />
						{tedi.scope === "personal" ? (
							<Badge variant="outline">Personal</Badge>
						) : null}
					</span>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="line-clamp-2 break-words"
					>
						{tediRoleLabel(tedi)}
					</Text>
					<Text as="span" role="label" tone="secondary">
						<TediLastActive tedi={tedi} />
					</Text>
				</span>
			</Link>
			<span className="shrink-0 pe-2">
				<RowActionsMenu label={`Actions for ${name}`}>
					<TediRowActions tedi={tedi} />
				</RowActionsMenu>
			</span>
		</li>
	);
}

function tediHref(tedi: TediType) {
	return `/team/${encodeURIComponent(tedi.id)}`;
}

export const ROSTER_COLUMNS: TableColumn<TediType>[] = [
	{
		header: "Name",
		sortKey: "name",
		cellClassName: "whitespace-normal",
		accessor: (tedi) => (
			<span className="flex min-w-0 items-center gap-3">
				<TediAvatar tedi={tedi} className="size-8" />
				<span className="grid min-w-0 gap-0.5">
					<Link
						variant="record"
						href={tediHref(tedi)}
						className="min-w-0 truncate font-medium text-kumo-strong"
					>
						{tedi.displayName ?? tedi.name}
					</Link>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="line-clamp-1 max-w-md break-words"
					>
						{tediRoleLabel(tedi)}
						{tedi.scope === "personal" ? " · Personal" : ""}
					</Text>
				</span>
			</span>
		),
	},
	{
		header: "Status",
		sortKey: "status",
		width: "10rem",
		accessor: (tedi) => <TediStatusBadge status={tedi.status} />,
	},
	{
		header: "Last activity",
		sortKey: "lastActivity",
		width: "10rem",
		cellClassName: "text-kumo-subtle",
		accessor: (tedi) => <TediLastActive tedi={tedi} />,
	},
];

export function TediRowActions({ tedi }: { tedi: TediType }) {
	const params = { tediId: tedi.id };
	const canManage = useCanManageTedis();
	const client = useQueryClient();
	const paused = tedi.status === "paused";
	const update = useMutation({
		...osQuery.tedis.update.mutationOptions(),
		onSuccess: async (saved) => {
			toast.success(
				`${saved.displayName ?? saved.name} ${saved.status === "paused" ? "paused" : "resumed"}`,
			);
			await Promise.all([
				client.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
				client.invalidateQueries({ queryKey: osQueryKeys.skillSchedules() }),
				client.invalidateQueries({
					queryKey: osQuery.osWorkspaces.schedules.listAll.key(),
				}),
			]);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not change tedi status")),
	});
	return (
		<>
			<DropdownMenuLinkItem
				render={<OsRouterLink to="/team/$tediId" params={params} />}
			>
				Open
			</DropdownMenuLinkItem>
			<DropdownMenuLinkItem
				render={<OsRouterLink to="/team/$tediId/authority" params={params} />}
			>
				Permissions
			</DropdownMenuLinkItem>
			<DropdownMenuLinkItem
				render={<OsRouterLink to="/team/$tediId/settings" params={params} />}
			>
				Settings
			</DropdownMenuLinkItem>
			{canManage &&
				tedi.runtimeState !== "archived" &&
				(paused || tedi.status === "active") && (
					<DropdownMenuItem
						className="flex-col items-start gap-0"
						disabled={update.isPending}
						onClick={() =>
							update.mutate({ ...params, status: paused ? "active" : "paused" })
						}
					>
						{paused ? "Resume" : "Pause"}
						<Text as="span" role="caption" tone="secondary">
							{paused
								? "Allow chats, schedules and new tasks again."
								: "Stop chats, schedules and new tasks."}
						</Text>
					</DropdownMenuItem>
				)}
			<DropdownMenuSeparator />
			<DropdownMenuItem
				onClick={async () => {
					if (await copyText(tedi.id)) toast.success("Tedi ID copied");
					else toast.warning("Copy it by hand; the clipboard is blocked");
				}}
			>
				Copy tedi ID
			</DropdownMenuItem>
		</>
	);
}

/** Interrupt only when tedis cannot run. */
export function RuntimeGateNotice() {
	const runtime = useQuery({
		...runtimeEntitlementsQueryOptions(),
		staleTime: 60_000,
	});
	if (runtime.isError) {
		return (
			<LoadError
				title={<>Plan status could not be checked</>}
				error={runtime.error}
				onRetry={() => {
					void runtime.refetch();
				}}
				retrying={runtime.isFetching}
				help={
					<>
						We could not confirm that tedis can run.{" "}
						<OsRouterLink to="/$page/{-$section}" params={{ page: "usage" }}>
							View usage
						</OsRouterLink>
					</>
				}
			/>
		);
	}
	const plan = runtime.data?.entitlement;
	if (planHasEnded(plan)) return <PlanEndedNotice />;
	if (!runtime.data || plan?.active) return null;

	return (
		<Alert variant="destructive">
			<AlertTitle>Tedis cannot run</AlertTitle>
			<AlertDescription>
				{plan
					? `${plan.planName} is inactive.`
					: "This organization has no plan."}{" "}
				<OsRouterLink to="/admin/billing">Review billing</OsRouterLink>
			</AlertDescription>
		</Alert>
	);
}
