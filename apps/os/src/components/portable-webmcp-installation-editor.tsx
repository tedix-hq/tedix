import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PortableWebMcpProfile } from "@tedix/api-contract/schemas/portable-webmcp";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Surface } from "@/components/kumo/surface";
import { osApi } from "@/lib/api";
import { absoluteTime } from "@/lib/time";
import { portableWebMcpConfigurationsQueryOptions } from "@/lib/query-options/connections";
import {
	type Configuration,
	PortableWebMcpRolloutSites,
	PortableWebMcpRoutes,
	publishPortableWebMcpRollout,
} from "./portable-webmcp-installation-form";

export function PortableWebMcpInstallationEditor({
	configuration,
	fallbackProfile,
}: {
	configuration: Configuration;
	fallbackProfile?: PortableWebMcpProfile;
}) {
	const client = useQueryClient();
	const [rolloutIds, setRolloutIds] = useState<string[]>([]);
	const [profile, setProfile] = useState<PortableWebMcpProfile>(
		configuration.profile ?? fallbackProfile ?? { version: 1, routes: [] },
	);
	const [changeSummary, setChangeSummary] = useState("Update page tools");
	const mutation = useMutation({
		mutationFn: (nextProfile: PortableWebMcpProfile) =>
			osApi.tedis.publishPortableWebMcpProfile({
				installationId: configuration.installationId,
				expectedRevision: configuration.revision,
				profile: nextProfile,
				changeSummary,
			}),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: portableWebMcpConfigurationsQueryOptions().queryKey,
			}),
	});
	const configurations =
		client.getQueryData<Configuration[]>(
			portableWebMcpConfigurationsQueryOptions().queryKey,
		) ?? [];
	const rolloutTargets = (
		configuration.installationId ? configurations : []
	).filter((item) => rolloutIds.includes(item.installationId));
	const rollout = useMutation({
		mutationFn: () =>
			publishPortableWebMcpRollout({
				profile,
				changeSummary: `Rollout: ${changeSummary}`,
				targets: rolloutTargets,
			}),
		onSettled: () =>
			client.invalidateQueries({
				queryKey: portableWebMcpConfigurationsQueryOptions().queryKey,
			}),
	});
	return (
		<Surface tier="panel" className="grid gap-4 p-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<p className="font-medium">Site {configuration.externalTenantId}</p>
					<p className="text-kumo-subtle type-tedix-label">
						Tool names on this site start with{" "}
						{configuration.hostTenantNamespace}
					</p>
				</div>
				<Badge
					variant={
						configuration.activation.status === "ready"
							? "success"
							: configuration.activation.status === "blocked"
								? "error"
								: "secondary"
					}
				>
					{configuration.activation.status === "ready"
						? `${configuration.activation.routeCount} page rules · ${configuration.activation.admittedToolCount} tools ready`
						: configuration.activation.status === "blocked"
							? `Blocked · ${configuration.activation.reasonCodes.join(", ")}`
							: "Nothing published yet"}
				</Badge>
				<Button
					variant="secondary"
					onClick={() =>
						setProfile({
							...profile,
							routes: [
								...profile.routes,
								{
									id: `route-${profile.routes.length + 1}`,
									match: { routeKey: `route-${profile.routes.length + 1}` },
									tools: [],
								},
							],
						})
					}
				>
					Add page rule
				</Button>
			</div>
			<PortableWebMcpRoutes
				eligibleTools={configuration.eligibleTools}
				profile={profile}
				setProfile={setProfile}
			/>
			<Label className="grid gap-1">
				What you changed
				<Input
					aria-label="What you changed"
					value={changeSummary}
					onChange={(event) => setChangeSummary(event.target.value)}
				/>
			</Label>
			<PortableWebMcpRolloutSites
				configurations={configurations}
				installationId={configuration.installationId}
				rolloutIds={rolloutIds}
				setRolloutIds={setRolloutIds}
				targetCount={rolloutTargets.length}
			/>
			<div className="flex flex-wrap gap-2">
				<Button
					loading={mutation.isPending}
					disabled={
						mutation.isPending ||
						profile.routes.some((route) => route.tools.length === 0)
					}
					onClick={() => mutation.mutate(profile)}
				>
					Publish changes
				</Button>
				<Button
					loading={rollout.isPending}
					variant="secondary"
					disabled={
						rollout.isPending ||
						rolloutTargets.length === 0 ||
						profile.routes.some((route) => route.tools.length === 0)
					}
					onClick={() => rollout.mutate()}
				>
					Publish to selected sites
				</Button>
				{configuration.history
					.slice()
					.reverse()
					.slice(1, 4)
					.map((revision) => (
						<Button
							key={revision.revision}
							variant="secondary"
							disabled={mutation.isPending}
							onClick={() => {
								setChangeSummary(`Restore revision ${revision.revision}`);
								mutation.mutate(revision.profile);
							}}
						>
							Restore version from {absoluteTime(revision.publishedAt)}
						</Button>
					))}
				{mutation.isSuccess && <Badge variant="success">Published</Badge>}
				{mutation.isError && (
					<span role="alert" className="text-kumo-danger">
						Could not publish the changes. If someone else published first,
						refresh the page and try again.
					</span>
				)}
				{rollout.isSuccess && (
					<Badge variant="success">Published to selected sites</Badge>
				)}
				{rollout.isError && (
					<span role="alert" className="text-kumo-danger">
						Publishing stopped. Refresh to see which sites were updated before a
						site was out of date or unavailable.
					</span>
				)}
			</div>
		</Surface>
	);
}
