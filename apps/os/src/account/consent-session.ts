import { useDescope, useSession } from "@descope/react-sdk/flows";
import { useEffect, useMemo, useRef, useState } from "react";
import { createInboundConsentApi } from "@/lib/api";
import type { ConsentOptions } from "@/account/consent-scope-groups";
import {
	consentOrganizationLimit,
	defaultConsentOrganizationIds,
	firstConsentOrganizationIds,
} from "./inbound-consent-scopes";

/** A session JWT that will not expire during the request it authorizes. */
export function inboundConsentSessionJwtUsable(
	jwt: string | null | undefined,
	nowMs = Date.now(),
): jwt is string {
	if (!jwt) return false;
	try {
		const payload = JSON.parse(
			atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")),
		) as { exp?: unknown };
		return (
			typeof payload.exp === "number" && payload.exp * 1000 > nowMs + 30_000
		);
	} catch {
		return false;
	}
}

export function sessionTenantHint(
	jwt: string | null | undefined,
): string | undefined {
	if (!inboundConsentSessionJwtUsable(jwt)) return undefined;
	try {
		const payload = JSON.parse(
			atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")),
		) as { dct?: unknown };
		return typeof payload.dct === "string" ? payload.dct : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Consent API calls carry the browser's Descope session, so a browser with
 * no Tedix OS session can still list workspaces and stage the organization
 * choice. The page signs a fresh browser in before the flow starts, because a
 * sign-in inside the flow leaves no session until the flow ends. When the SDK
 * holds no usable token, one refresh reads it from the auth-host cookie.
 */
export function useInboundConsentApi() {
	const descope = useDescope();
	const { sessionToken } = useSession();
	const [sessionTenant, setSessionTenant] = useState(() =>
		sessionTenantHint(sessionToken),
	);
	const sessionTokenRef = useRef(sessionToken);
	sessionTokenRef.current = sessionToken;
	const consentApi = useMemo(() => {
		let refreshing: Promise<string> | null = null;
		return createInboundConsentApi(async () => {
			if (inboundConsentSessionJwtUsable(sessionTokenRef.current)) {
				setSessionTenant(sessionTenantHint(sessionTokenRef.current));
				return sessionTokenRef.current;
			}
			refreshing ??= descope
				.refresh(undefined, false)
				.then((result) => {
					const jwt = result.ok ? result.data?.sessionJwt : undefined;
					if (!jwt) throw new Error("Consent sign-in unavailable");
					setSessionTenant(sessionTenantHint(jwt));
					return jwt;
				})
				.finally(() => {
					refreshing = null;
				});
			return refreshing;
		});
	}, [descope]);
	return { consentApi, sessionTenant };
}

export function useConsentOrganizations({
	consentApi,
	consentOptions,
	tenant,
	sessionTenant,
}: {
	consentApi: ReturnType<typeof useInboundConsentApi>["consentApi"];
	consentOptions: ConsentOptions | null;
	tenant: string | undefined;
	sessionTenant: string | undefined;
}) {
	const descope = useDescope();
	const [organizations, setOrganizations] = useState<
		Array<{ id: string; name: string }>
	>([]);
	const [organizationsLoading, setOrganizationsLoading] = useState(true);
	const [organizationsError, setOrganizationsError] = useState(false);
	const [organizationsReload, setOrganizationsReload] = useState(0);
	const [selectedTenantIds, setSelectedTenantIds] = useState<string[]>([]);
	const [directoryReload, setDirectoryReload] = useState(0);
	const [workspaceDirectory, setWorkspaceDirectory] = useState<{
		eligibleTenants: Map<string, string> | null;
		error: boolean;
	} | null>(null);
	useEffect(() => {
		let active = true;
		setWorkspaceDirectory({
			eligibleTenants: null,
			error: false,
		});
		void (async () => {
			const workspaces: Awaited<
				ReturnType<typeof consentApi.listMyWorkspaces>
			>["data"] = [];
			// The directory pages at 100; a person can belong to more workspaces.
			for (let offset = 0; ;) {
				const page = await consentApi.listMyWorkspaces({ limit: 100, offset });
				if (!active) return workspaces;
				workspaces.push(...page.data);
				if (!page.pagination.hasMore || page.data.length === 0) {
					return workspaces;
				}
				offset += page.data.length;
			}
		})()
			.then((workspaces) => {
				if (!active) return;
				setWorkspaceDirectory({
					eligibleTenants: new Map(
						workspaces
							.filter(
								(workspace) =>
									workspace.org.provisionComplete &&
									workspace.surfaces.some(
										(surface) =>
											surface.surface === "mcp" &&
											surface.provisioned &&
											Boolean(surface.canonicalUrl),
									),
							)
							.flatMap(({ org }) =>
								org.descopeTenantId
									? [[org.descopeTenantId, org.name] as const]
									: [],
							),
					),
					error: false,
				});
			})
			.catch(() => {
				if (active) {
					setWorkspaceDirectory({
						eligibleTenants: null,
						error: true,
					});
				}
			});
		return () => {
			active = false;
		};
	}, [consentApi, directoryReload]);
	const currentDirectory = workspaceDirectory;
	const eligibleTenants =
		currentDirectory?.eligibleTenants ?? new Map<string, string>();
	const directoryLoading =
		!currentDirectory?.eligibleTenants && !currentDirectory?.error;
	const directoryError = Boolean(currentDirectory?.error);
	// Use the same organization names as Desktop and CLI. The identity
	// provider can append an internal suffix to a personal organization.
	const visibleOrganizations = organizations
		.filter(({ id }) => eligibleTenants.has(id))
		.map(({ id, name }) => ({ id, name: eligibleTenants.get(id) || name }));
	const bulkOrganizationIds = firstConsentOrganizationIds(visibleOrganizations);
	const selectedOrganizations = visibleOrganizations.filter((organization) =>
		selectedTenantIds.includes(organization.id),
	);
	const selectedOrganizationsValid = selectedTenantIds.every((id) =>
		visibleOrganizations.some((organization) => organization.id === id),
	);
	useEffect(() => {
		let active = true;
		setOrganizations([]);
		setSelectedTenantIds([]);
		if (!currentDirectory?.eligibleTenants || !consentOptions) {
			setOrganizationsLoading(false);
			setOrganizationsError(false);
			return;
		}
		const eligibleTenantIds = [...currentDirectory.eligibleTenants.keys()];
		if (eligibleTenantIds.length === 0) {
			setOrganizationsLoading(false);
			setOrganizationsError(false);
			return;
		}
		setOrganizationsLoading(true);
		setOrganizationsError(false);
		void (async () => {
			const tenants: Array<{ id: string; name: string }> = [];
			// Descope rejects myTenants requests containing more than ten IDs.
			for (let offset = 0; offset < eligibleTenantIds.length; offset += 10) {
				if (!active) return [];
				const result = await descope.myTenants(
					eligibleTenantIds.slice(offset, offset + 10),
				);
				if (!result.ok || !result.data) {
					throw new Error("Organization lookup unavailable");
				}
				tenants.push(...result.data.tenants);
			}
			return tenants;
		})()
			.then((tenants) => {
				if (!active) return;
				setOrganizations(tenants.map(({ id, name }) => ({ id, name })));
				setSelectedTenantIds(
					defaultConsentOrganizationIds(
						consentOptions,
						tenants,
						tenant ?? sessionTenant,
						consentOrganizationLimit(consentOptions.supportedScopes),
					),
				);
				setOrganizationsError(false);
				setOrganizationsLoading(false);
			})
			.catch(() => {
				if (active) {
					setOrganizations([]);
					setOrganizationsError(true);
					setOrganizationsLoading(false);
				}
			});
		return () => {
			active = false;
		};
	}, [
		descope,
		tenant,
		sessionTenant,
		organizationsReload,
		currentDirectory?.eligibleTenants,
		consentOptions,
	]);
	const retryOrganizations = () => {
		setOrganizationsReload((count) => count + 1);
		setDirectoryReload((count) => count + 1);
	};
	return {
		selectedTenantIds,
		setSelectedTenantIds,
		visibleOrganizations,
		bulkOrganizationIds,
		selectedOrganizations,
		selectedOrganizationsValid,
		organizationsLoading,
		organizationsError,
		directoryLoading,
		directoryError,
		retryOrganizations,
	};
}
