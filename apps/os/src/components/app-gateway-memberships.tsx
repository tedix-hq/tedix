import { AppWindow } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import { useMemo } from "react";
import { LoadError } from "@/components/kumo/alert";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionActions,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import {
	APPS_MANAGE_DENIED_REASON,
	useCanManageApps,
} from "@/lib/app-permissions";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	appGatewayMembershipsQueryOptions,
	appListQueryOptions,
} from "@/lib/query-options/apps";
import { useSmallImage } from "@/shared/hosted-image";

const GATEWAY_APPS_LIMIT = 100;

function GatewayAppRow({
	app,
	enabled,
	canManage,
}: {
	app: AppListItem;
	enabled: boolean;
	canManage: boolean;
}) {
	const client = useQueryClient();
	const mutation = useMutation({
		mutationFn: (next: boolean) =>
			osApi.apps.setGatewayMembership({ appId: app.id, enabled: next }),
		onSuccess: (_data, next) => {
			toast.success(
				next
					? `${app.name} is now reachable`
					: `${app.name} is no longer reachable`,
			);
		},
		onError: (error) => {
			toast.error(errorMessage(error, `Could not update ${app.name}`));
		},
		onSettled: async () => {
			await client.invalidateQueries({ queryKey: osQueryKeys.apps() });
		},
	});
	const checked = mutation.isPending ? Boolean(mutation.variables) : enabled;
	const logo = useSmallImage(app.logoUrl);
	return (
		<li className="flex min-w-0 items-center gap-3 px-4 py-3">
			<IconFrame size="sm" className="shrink-0 overflow-hidden">
				{logo.src ? (
					<img
						src={logo.src}
						alt=""
						className="size-full object-cover"
						onError={logo.onError}
					/>
				) : (
					<AppWindow size={16} aria-hidden="true" />
				)}
			</IconFrame>
			<div className="grid min-w-0 flex-1 gap-0.5">
				<Link
					variant="record"
					href={`/apps/${app.id}`}
					className="min-w-0 truncate font-medium type-tedix-body"
				>
					{app.name}
				</Link>
				{app.description ? (
					<Text as="span" role="label" tone="secondary" className="truncate">
						{app.description}
					</Text>
				) : null}
			</div>
			<Switch
				className="shrink-0"
				aria-label={`Include ${app.name}`}
				checked={checked}
				disabled={!canManage || mutation.isPending}
				title={canManage ? undefined : APPS_MANAGE_DENIED_REASON}
				onCheckedChange={(next) => mutation.mutate(next)}
			/>
		</li>
	);
}

export function GatewayMemberships({ gatewayId }: { gatewayId: string }) {
	const canManage = useCanManageApps();
	const apps = useQuery(appListQueryOptions(GATEWAY_APPS_LIMIT));
	const memberships = useQuery(appGatewayMembershipsQueryOptions());
	const enabledById = useMemo(
		() =>
			new Map(
				(memberships.data?.memberships ?? []).map((row) => [
					row.appId,
					row.enabled,
				]),
			),
		[memberships.data],
	);
	const rows = (apps.data?.data ?? []).filter((app) => app.id !== gatewayId);
	const onCount = rows.filter((app) => enabledById.get(app.id)).length;
	const pending = apps.isPending || memberships.isPending;
	const error = apps.error ?? memberships.error;

	return (
		<PageSection aria-labelledby="gateway-apps-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="gateway-apps-title">Apps it reaches</SectionTitle>
					<SectionDescription>
						Your AI tool can use the apps switched on here. Turning one off
						hides it from the AI tool; the app stays installed and no one&apos;s
						account changes. Open an app to choose which of its tools are
						available.
					</SectionDescription>
				</SectionHeading>
				{!pending && !error ? (
					<SectionActions>
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="whitespace-nowrap"
						>
							{onCount} of {rows.length} on
						</Text>
					</SectionActions>
				) : null}
			</SectionHeader>
			{pending ? (
				<ListSkeleton rows={2} />
			) : error ? (
				<LoadError
					onRetry={() => {
						void apps.refetch();
						void memberships.refetch();
					}}
					title="Apps could not be loaded"
					error={apps.error ?? memberships.error}
					retrying={apps.isFetching || memberships.isFetching}
				/>
			) : rows.length === 0 ? (
				<Text as="p" role="body" tone="secondary">
					No other apps are installed yet. Install an app and it can be added
					here.
				</Text>
			) : (
				<Collection aria-label="Apps it reaches">
					{rows.map((app) => (
						<GatewayAppRow
							key={app.id}
							app={app}
							enabled={enabledById.get(app.id) ?? false}
							canManage={canManage}
						/>
					))}
				</Collection>
			)}
			{!canManage && rows.length > 0 ? (
				<Text as="p" role="body" tone="secondary">
					{APPS_MANAGE_DENIED_REASON}
				</Text>
			) : null}
		</PageSection>
	);
}
