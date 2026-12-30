import type {
	EligibilityBadge,
	EligibilityResult,
} from "@tedix/api-contract/schemas/app-gating";
import type { AppListItem } from "@tedix/api-contract/schemas/app";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	accountsAppUses,
	appRecovery,
	appConnectionStatus,
	appNeedsSetup,
	appGatewayStatus,
	appServiceStatus,
	completedServiceCheck,
	visibleInstalledApps,
	type AppServiceCheck,
} from "@/components/apps-page-model";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import {
	appGatewayMembershipsQueryOptions,
	installedAppEligibilityQueryOptions,
	installedAppsQueryOptions,
} from "@/lib/query-options/apps";
import { installedAppConnectionsQueryOptions } from "@/lib/query-options/connections";
import { errorMessage } from "@/lib/orpc-error";

export type InstalledAppRow = ReturnType<typeof buildAppRow>;

function buildAppRow({
	app,
	connectionRowsByApp,
	connectionsComplete,
	connectionsLoading,
	gatewayState,
	serviceCheck,
}: {
	app: AppListItem;
	connectionRowsByApp: Map<string, ConnectionInventoryRow[]>;
	connectionsComplete: boolean;
	connectionsLoading: boolean;
	gatewayState: Parameters<typeof appGatewayStatus>[0];
	serviceCheck: AppServiceCheck | undefined;
}) {
	const connectionRows = Array.from(
		new Set([
			...(connectionRowsByApp.get(app.id) ?? []),
			...(connectionRowsByApp.get(app.slug) ?? []),
		]),
	);
	const accounts = accountsAppUses(connectionRows, app);
	return {
		app,
		connection:
			app.noSignIn && !accounts.length
				? { label: "Ready · No sign-in needed", tone: "done" as const }
				: appConnectionStatus(
						accounts,
						connectionsComplete,
						connectionsLoading,
					),
		gateway: appGatewayStatus(gatewayState),
		recovery: appRecovery(app, accounts),
		needsSetup: appNeedsSetup(app, accounts),
		service: appServiceStatus(serviceCheck),
		check: serviceCheck,
		providerLogoUrl:
			connectionRows.find((row) => row.provider.logoUrl)?.provider.logoUrl ??
			null,
	};
}

export function useInstalledApps() {
	const apps = useInfiniteQuery(installedAppsQueryOptions());
	useLoadRemainingPages(apps);

	// One batch read ties every installed app to its required grants
	// (connectors/scopes/plan/entitlements) and per-tool availability.
	// Degrades gracefully: the app list renders without badges on failure.
	const eligibility = useQuery({
		...installedAppEligibilityQueryOptions(),
		staleTime: 60_000,
	});
	const gatewayMemberships = useQuery({
		...appGatewayMembershipsQueryOptions(),
		staleTime: 60_000,
	});
	const gatewayId = gatewayMemberships.data?.gateway?.id;
	const installedApps = useMemo(
		() =>
			visibleInstalledApps(
				apps.data?.pages.flatMap((page) => page.data) ?? [],
				gatewayId,
			),
		[apps.data, gatewayId],
	);
	const organizationConnections = useInfiniteQuery(
		installedAppConnectionsQueryOptions("organization"),
	);
	const personalConnections = useInfiniteQuery(
		installedAppConnectionsQueryOptions("personal"),
	);
	useLoadRemainingPages(organizationConnections);
	useLoadRemainingPages(personalConnections);
	const connectionsComplete = [
		organizationConnections,
		personalConnections,
	].every(
		(query) =>
			!query.hasNextPage &&
			query.data?.pages.every((page) => page.referencesComplete),
	);
	const connectionsLoading =
		organizationConnections.isFetching || personalConnections.isFetching;
	const [serviceChecks, setServiceChecks] = useState<
		Record<string, AppServiceCheck>
	>({});
	const checkService = async (app: AppListItem) => {
		setServiceChecks((current) => ({
			...current,
			[app.id]: {
				status: "checking",
				toolCount: current[app.id]?.toolCount ?? null,
				detail: `Checking ${app.slug}'s MCP protocol service…`,
			},
		}));
		try {
			const result = await (
				await import("@/lib/api")
			).osDirectReadApi.mcpHealth.run({
				appSlug: app.slug,
				includeTools: app.noSignIn,
				authStrategy: "auto",
				tasksExtension: "ignore",
			});
			setServiceChecks((current) => ({
				...current,
				[app.id]: completedServiceCheck(result),
			}));
		} catch (error) {
			setServiceChecks((current) => ({
				...current,
				[app.id]: {
					status: "error",
					checkedAt: new Date().toISOString(),
					toolCount: null,
					detail: errorMessage(error, "The MCP service check could not run."),
				},
			}));
		}
	};

	const eligibilityByAppId = useMemo(() => {
		const map: Record<
			string,
			{ badge: EligibilityBadge; result: EligibilityResult }
		> = {};
		for (const entry of eligibility.data ?? []) {
			map[entry.appId] = { badge: entry.badge, result: entry.result };
		}
		return map;
	}, [eligibility.data]);
	const gatewayMembershipByAppId = useMemo(
		() =>
			new Map(
				(gatewayMemberships.data?.memberships ?? []).map((membership) => [
					membership.appId,
					membership.enabled,
				]),
			),
		[gatewayMemberships.data],
	);
	const connectionRowsByApp = useMemo(() => {
		const map = new Map<string, ConnectionInventoryRow[]>();
		for (const row of [
			...(organizationConnections.data?.pages.flatMap((page) => page.rows) ??
				[]),
			...(personalConnections.data?.pages.flatMap((page) => page.rows) ?? []),
		]) {
			for (const reference of row.references) {
				for (const key of [reference.appId, reference.appSlug]) {
					map.set(key, [...(map.get(key) ?? []), row]);
				}
			}
		}
		return map;
	}, [organizationConnections.data, personalConnections.data]);
	const appRows = installedApps.map((app) =>
		buildAppRow({
			app,
			connectionRowsByApp,
			connectionsComplete,
			connectionsLoading,
			gatewayState: gatewayMemberships.data
				? gatewayMemberships.data.gateway
					? gatewayMembershipByAppId.get(app.id)
						? "enabled"
						: "disabled"
					: "unavailable"
				: undefined,
			serviceCheck: serviceChecks[app.id],
		}),
	);
	const gateway = gatewayMemberships.data?.gateway;
	const includedCount = (gatewayMemberships.data?.memberships ?? []).filter(
		(membership) => membership.enabled,
	).length;

	return {
		apps,
		eligibility,
		installedApps,
		appRows,
		eligibilityByAppId,
		serviceChecks,
		checkService,
		gateway,
		includedCount,
	};
}
