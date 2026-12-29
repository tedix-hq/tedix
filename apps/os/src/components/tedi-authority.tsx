import { useQuery } from "@tanstack/react-query";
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
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { TediPermissionToggles } from "@/components/tedi-permission-toggles";
import { TediPolicyHistory } from "@/components/tedi-policy-history";
import { TediChangeTrail } from "@/components/tedi-change-trail";
import { TediPinHistory } from "@/components/tedi-pin-history";
import { WorkspaceAppRenderer } from "@/components/workspace-app-renderer";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { isAuthorizationError } from "@/lib/orpc-error";
import { tediRuntimeToolsQueryOptions } from "@/lib/query-options/apps";
import {
	earnedDelegationProfileQueryOptions,
	tediDetailQueryOptions,
} from "@/lib/query-options/tedis";
import { DelegationDecisions } from "./delegation-decisions";
import { EarnedAuthorityPanel } from "./tedi-earned-authority-panel";

function TediRuntimeTools({ tediId }: { tediId: string }) {
	const tools = useQuery(tediRuntimeToolsQueryOptions(tediId));

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>App tools</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			{tools.isPending && (
				<div role="status" aria-label="Loading app tools">
					<ListSkeleton rows={2} />
				</div>
			)}
			{tools.isError && (
				<LoadError
					title="Couldn’t load app tools"
					error={tools.error}
					onRetry={() => void tools.refetch()}
					retrying={tools.isFetching}
				/>
			)}
			{tools.isSuccess &&
				(tools.data.length === 0 ? (
					<Text tone="secondary">No app tools are available to this tedi.</Text>
				) : (
					<Surface>
						<ul className="m-0 list-none divide-y divide-kumo-line p-0">
							{tools.data.map((tool, index) => (
								<li
									key={`${tool.name}-${index}`}
									className="space-y-1 px-4 py-3"
								>
									<div className="flex flex-wrap items-center gap-2">
										<Text as="span" className="break-all font-medium">
											{tool.name}
										</Text>
										<Badge variant={tool.available ? "success" : "warning"}>
											{tool.available ? "Available" : "Unavailable"}
										</Badge>
									</div>
									<Text role="label" tone="secondary">
										{tool.description}
									</Text>
									{!tool.available && (
										<Text role="label" className="break-words">
											{tool.unavailableReason ||
												"The app’s eligibility check did not include this tool."}
										</Text>
									)}
								</li>
							))}
						</ul>
					</Surface>
				))}
		</PageSection>
	);
}

/**
 * A tedi's Permissions tab: the owner's on/off switches, the track record
 * behind earned permissions from the canonical earned-delegation profile, and
 * the history of the policy pack the tedi is pinned to, and who changed any of
 * these and when.
 * The evidence-backed verbs on `earnedDelegation.*` (grant, restrict, revoke,
 * promote) sit on the `settings:manage` / `earned-delegation:govern` plane and
 * are not reachable here.
 */
export function TediAuthority({ tediId }: { tediId: string }) {
	const organizationId = useOsOperationalContext().data?.organization.id;
	const tedi = useQuery(tediDetailQueryOptions(tediId));
	const profile = useQuery({
		...earnedDelegationProfileQueryOptions(tediId),
		staleTime: 60_000,
	});

	const refused = isAuthorizationError(profile.error);
	const currentProfile =
		profile.isSuccess && !profile.isFetching ? profile.data : undefined;

	return (
		<>
			{organizationId && (
				<WorkspaceAppRenderer
					manifest={{
						entry: "tedix:app/team-rules",
						capabilities: [],
						config: { organizationId },
					}}
				/>
			)}
			<TediPermissionToggles
				tediId={tediId}
				tediName={tedi.data?.displayName ?? tedi.data?.name ?? "this tedi"}
			/>
			<PageSection>
				<SectionHeader>
					<SectionHeading>
						<SectionTitle>Track record</SectionTitle>
						<SectionDescription>
							The checked work behind earned permissions, and what it needs to
							earn more.
						</SectionDescription>
					</SectionHeading>
				</SectionHeader>
				{(profile.isPending || (profile.isFetching && !profile.isError)) && (
					<div role="status" aria-label="Loading track record">
						<ListSkeleton rows={2} />
					</div>
				)}
				{profile.isError && (
					<LoadError
						title={
							refused
								? "You do not have access to this tedi's track record"
								: "The track record could not be loaded"
						}
						error={profile.error}
						help={
							profile.data && !refused
								? "Earlier results are hidden until they load again, so current permissions are unknown."
								: undefined
						}
						onRetry={() => void profile.refetch()}
						retrying={profile.isFetching}
					/>
				)}
				{currentProfile && <EarnedAuthorityPanel profile={currentProfile} />}
			</PageSection>
			<TediRuntimeTools tediId={tediId} />
			<DelegationDecisions tediId={tediId} />
			<TediPolicyHistory
				tediId={tediId}
				tediName={tedi.data?.displayName ?? tedi.data?.name ?? "this tedi"}
			/>
			<TediPinHistory tediId={tediId} />
			<TediChangeTrail tediId={tediId} />
		</>
	);
}
