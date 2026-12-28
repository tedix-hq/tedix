import { Link } from "@/components/kumo/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useReducer } from "react";
import type { z } from "zod";
import type { PersonalReadConsentConfigSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Card, CardContent } from "@/components/kumo/card";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	workspaceResourcesQueryOptions,
	workspaceSchedulesQueryOptions,
} from "@/lib/query-options/workspaces";

export function PersonalReadConsentApp({
	workspaceId,
	config,
}: {
	workspaceId: string;
	config: z.infer<typeof PersonalReadConsentConfigSchema>;
}) {
	const client = useQueryClient();
	const grants = useQuery({
		...osQuery.personalResourceDelegations.list.queryOptions({
			input: { limit: 100 },
		}),
		retry: false,
	});
	const now = new Date().toISOString();
	const activeGrants = (grants.data ?? []).filter(
		(grant) =>
			grant.workspaceId === workspaceId &&
			grant.skillId === config.skillId &&
			!grant.revokedAt &&
			!grant.lapsed &&
			grant.expiresAt > now &&
			grant.operations.includes("read"),
	);
	const nextExpiry = Math.min(
		...activeGrants.map((grant) => Date.parse(grant.expiresAt)),
	);
	const [, refreshExpiry] = useReducer((value: number) => value + 1, 0);
	useEffect(() => {
		if (!Number.isFinite(nextExpiry)) return;
		// Long-lived grants exceed the browser's maximum timeout delay.
		const timer = setTimeout(
			refreshExpiry,
			Math.min(Math.max(0, nextExpiry - Date.now()), 2_147_483_647),
		);
		return () => clearTimeout(timer);
	}, [nextExpiry, now]);
	const allowed = new Set(activeGrants.map((grant) => grant.providerId));
	const missing = config.providers.filter(
		(provider) => !allowed.has(provider.id),
	);
	const names = config.providers.map((provider) => provider.name).join(" and ");
	const allow = useMutation({
		mutationFn: async () => {
			const disconnected: string[] = [];
			const blocked: string[] = [];
			for (const provider of missing) {
				const result = await osApi.osWorkspaces.schedules.allowPersonalRead({
					workspaceId,
					resourceId: config.resourceId,
					providerId: provider.id,
				});
				if (result.status === "not_connected") disconnected.push(provider.name);
				else if (result.blockedBy.length > 0) blocked.push(provider.name);
			}
			return { disconnected, blocked };
		},
		onSettled: () =>
			Promise.all([
				client.invalidateQueries({
					queryKey: osQuery.personalResourceDelegations.list.key(),
				}),
				client.invalidateQueries({
					queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
				}),
				client.invalidateQueries({
					queryKey: workspaceSchedulesQueryOptions(workspaceId).queryKey,
				}),
			]),
	});
	return (
		<Card>
			<CardContent className="grid gap-3">
				<Text as="h3" weight="medium">
					Read-only access
				</Text>
				<Text>
					Allow {config.workerName} to read your connected {names} for this
					scheduled skill. This never permits sending, editing or deleting. You
					can revoke access in Resources.
				</Text>
				{missing.length === 0 && !grants.isPending ? (
					<Text role="label">Read-only access is allowed.</Text>
				) : (
					<Button
						disabled={grants.isPending || grants.isError || allow.isPending}
						onClick={() => allow.mutate()}
					>
						Let the {config.workerName} read my {names} (read-only)
					</Button>
				)}
				{allow.data && allow.data.disconnected.length > 0 && (
					<Text>
						Connect your {allow.data.disconnected.join(" and ")} in{" "}
						<Link href="/account/connections">Connections</Link>, then return
						here.
					</Text>
				)}
				{allow.data && allow.data.blocked.length > 0 && (
					<Text tone="error">
						Your {allow.data.blocked.join(" and ")} settings still block this
						skill. Allow it under Who can use this account in{" "}
						<Link href="/account/connections">Connections</Link>.
					</Text>
				)}
				{grants.isError ? (
					<LoadError
						title={errorMessage(
							allow.error ?? grants.error,
							"Couldn't load your read-only access.",
						)}
						onRetry={() => grants.refetch()}
						retrying={grants.isFetching}
					/>
				) : allow.isError ? (
					<Text role="label" tone="error">
						{errorMessage(allow.error, "Couldn't allow read-only access.")}
					</Text>
				) : null}
			</CardContent>
		</Card>
	);
}
