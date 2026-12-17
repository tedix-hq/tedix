import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TediPermission } from "@tedix/api-contract/schemas/earned-delegation";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { humanize } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { tediPermissionsQueryOptions } from "@/lib/query-options/tedis";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

export const PERMISSION_LEVEL_LABELS: Record<
	NonNullable<TediPermission["level"]>,
	string
> = {
	observe: "observe only",
	recommend: "make recommendations",
	execute_preapproved: "act with prior approval",
	execute_reviewed: "act with review",
	autonomous: "act independently",
	delegate: "may delegate",
};

/** Why a permission is on or off, in the words the Team page shows. */
export function permissionStateLabel(permission: TediPermission): string {
	if (permission.source === "earned") return "Earned";
	if (permission.source === "granted") return "Granted by owner";
	if (permission.ownerSetting?.setting === "removed") {
		return "Earned, turned off by owner";
	}
	if (permission.earned) return `Off, earned grant ${permission.earned.status}`;
	return "Off, not earned yet";
}

/** One switch per permission; read-only badges for anyone but an owner. */
export function TediPermissionList({
	permissions,
	tediName,
	canChange,
	pendingActivityId = null,
	onToggle,
}: {
	permissions: readonly TediPermission[];
	tediName: string;
	canChange: boolean;
	pendingActivityId?: string | null;
	onToggle?: (activityId: string, enabled: boolean) => void;
}) {
	if (permissions.length === 0) {
		return (
			<Text as="span" role="label" tone="secondary">
				No permissions are defined for this organization yet.
			</Text>
		);
	}
	return (
		<ul className="m-0 grid list-none gap-2 p-0">
			{permissions.map((permission) => (
				<li
					key={permission.activity.id}
					className="flex min-w-0 items-start gap-3"
				>
					<span className="grid min-w-0 flex-1 gap-0.5">
						<span className="flex min-w-0 flex-wrap items-center gap-1.5">
							<Text
								as="span"
								role="label"
								weight="medium"
								className="min-w-0 break-words text-kumo-default"
							>
								{permission.activity.name}
							</Text>
							<Badge
								variant={
									permission.source === "earned"
										? "success"
										: permission.source === "granted"
											? "info"
											: "outline"
								}
							>
								{permissionStateLabel(permission)}
							</Badge>
						</span>
						<Text as="span" role="label" tone="secondary">
							{permission.level
								? `May ${PERMISSION_LEVEL_LABELS[permission.level]}`
								: "Not in use"}
							{" · "}
							{humanize(permission.activity.riskLevel)} risk
						</Text>
					</span>
					{canChange ? (
						<Switch
							className="mt-0.5 shrink-0"
							size="sm"
							aria-label={`${permission.activity.name} for ${tediName}`}
							checked={permission.enabled}
							disabled={pendingActivityId !== null}
							onCheckedChange={(next) =>
								onToggle?.(permission.activity.id, next)
							}
						/>
					) : (
						<Badge
							className="shrink-0"
							variant={permission.enabled ? "success" : "secondary"}
						>
							{permission.enabled ? "On" : "Off"}
						</Badge>
					)}
				</li>
			))}
		</ul>
	);
}

/**
 * A tedi's permissions on its Permissions tab. Earned permissions come from verified
 * work; an owner can also turn one on or off directly. The server refuses
 * anyone but a signed-in owner and records every change in the audit log.
 */
export function TediPermissionToggles({
	tediId,
	tediName,
}: {
	tediId: string;
	tediName: string;
}) {
	const queryClient = useQueryClient();
	const context = useOsOperationalContext();
	const canChange = context.data?.authority.role === "owner";
	const permissions = useQuery(tediPermissionsQueryOptions(tediId));
	const toggle = useMutation({
		mutationFn: (input: { activityId: string; enabled: boolean }) =>
			osApi.earnedDelegation.setPermission({ tediId, ...input }),
		// The earned-permission summary below reads the same permissions through
		// the delegation profile, so both domains refetch.
		onSettled: () =>
			Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.earnedDelegation(),
				}),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
				queryClient.invalidateQueries({
					queryKey: osQueryKeys.auditByResource(),
				}),
			]),
	});
	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Permissions</SectionTitle>
					<SectionDescription>
						{canChange
							? "What this tedi may do. Earned permissions come from checked work. You can turn any of them on or off; each change is recorded in the audit log."
							: "What this tedi may do. Earned permissions come from checked work. Only an owner can turn one on or off."}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{permissions.isPending ? (
				<ListSkeleton rows={2} />
			) : permissions.isError ? (
				<LoadError
					title="Permissions are unavailable"
					error={permissions.error}
					onRetry={() => void permissions.refetch()}
					retrying={permissions.isFetching}
				/>
			) : (
				<Surface className="px-4 py-3">
					<TediPermissionList
						permissions={permissions.data.permissions}
						tediName={tediName}
						canChange={canChange}
						pendingActivityId={
							toggle.isPending ? toggle.variables.activityId : null
						}
						onToggle={(activityId, enabled) =>
							toggle.mutate({ activityId, enabled })
						}
					/>
				</Surface>
			)}
			{toggle.isError ? (
				<span className="type-tedix-label text-kumo-danger" role="alert">
					The change was not saved: {errorMessage(toggle.error)}
				</span>
			) : null}
		</PageSection>
	);
}
