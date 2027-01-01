import { ArrowSquareOut, Plugs } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { friendlyProviderName } from "@/components/account-list-model";
import { usableLogoUrl } from "@/lib/app-icon";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { connectionProvidersQueryOptions } from "@/lib/query-options/connections";
import { WorkspacePersonalAccess } from "./workspace-personal-access";
import { WorkspaceStandingAccess } from "./workspace-standing-access";
import { workspaceResourcesQueryOptions } from "@/lib/query-options/workspaces";
import {
	isAppConnectionSource,
	sourceHealth,
	sourceHost,
	sourceLabel,
	sourceOrigin,
	sourceTarget,
	sourceTypeLabel,
	type WorkspaceSource,
} from "@/lib/workspace-sources";

/** The Tedix mark, for sources Tedix itself holds (files, outputs). */
const TEDIX_LOGO = "/icon-192.png";

/**
 * Connected sources as cards on the same grid as Files: the app's logo, the
 * source's name, a type chip, whose account it is, and Open. Logos and app
 * names come from the provider catalog the Connections page reads.
 */
export function WorkspaceSourceCards({
	sources,
	onOpenOutput,
	workspaceId,
}: {
	sources: readonly WorkspaceSource[];
	onOpenOutput: (outputId: string) => void;
	workspaceId: string;
}) {
	// Logos are decoration: a slow or denied catalog leaves the plain tile.
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [removing, setRemoving] = useState<WorkspaceSource | null>(null);
	const [removeOpen, setRemoveOpen] = useState(false);
	const isWorkspaceFile = (source: WorkspaceSource) =>
		source.providerId === "tedix" && source.resourceType === "file";
	// Removing a file deletes it from the workspace; an app link only stops the skills using it.
	const isRemovable = (source: WorkspaceSource) =>
		isWorkspaceFile(source) || isAppConnectionSource(source);
	async function openFile(source: WorkspaceSource) {
		// Open during the click so Safari permits the tab even if the lookup is slow.
		const opened = window.open("about:blank", "_blank");
		const tab = opened?.closed ? null : opened;
		if (tab) tab.opener = null;
		setBusy(source.id);
		setError(null);
		try {
			const file = await osApi.osWorkspaces.resources.getFile({
				workspaceId,
				resourceId: source.id,
			});
			if (!tab) window.location.assign(file.url);
			else if (!tab.closed) tab.location.replace(file.url);
		} catch {
			tab?.close();
			setError(`Could not open ${source.name}.`);
		} finally {
			setBusy(null);
		}
	}
	async function removeSource(source: WorkspaceSource) {
		setBusy(source.id);
		setError(null);
		try {
			await osApi.osWorkspaces.resources.remove({
				workspaceId,
				resourceId: source.id,
				expectedUpdatedAt: source.updatedAt,
			});
			await queryClient.invalidateQueries({
				queryKey: workspaceResourcesQueryOptions(workspaceId).queryKey,
			});
			setRemoveOpen(false);
		} catch {
			setError(`Could not remove ${source.name}.`);
		} finally {
			setBusy(null);
		}
	}
	const providers = useQuery({
		...connectionProvidersQueryOptions(),
		staleTime: 60_000,
		retry: false,
	});
	const providerById = new Map(
		(providers.data?.data ?? []).map((provider) => [provider.appId, provider]),
	);
	return (
		<>
			<ul
				aria-label="Connected sources"
				className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3"
			>
				{sources.map((source) => {
					// An app link names the app it stands for, not "Tedix".
					const appId = isAppConnectionSource(source)
						? source.providerResourceId
						: source.providerId;
					const provider = providerById.get(appId);
					const providerName = provider
						? friendlyProviderName(provider)
						: sourceLabel(appId);
					const logo =
						source.providerId === "tedix" && !isAppConnectionSource(source)
							? TEDIX_LOGO
							: usableLogoUrl(provider?.logoUrl ?? null);
					const target = sourceTarget(source);
					const health = sourceHealth(source);
					const outsideHost =
						target?.kind === "link" && target.external
							? sourceHost(target.href)
							: null;
					return (
						<li key={source.id} className="min-w-0">
							<Surface
								tier="panel"
								render={
									<article
										aria-label={source.name}
										data-workspace-source={source.id}
									/>
								}
								className="flex h-full min-w-0 flex-col gap-3 p-3"
							>
								<div className="flex min-w-0 items-start gap-3">
									{logo ? (
										<img
											src={logo}
											alt=""
											className="size-10 shrink-0 rounded-lg border border-kumo-hairline bg-kumo-base object-contain p-1.5"
										/>
									) : (
										<span
											aria-hidden
											className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-kumo-hairline bg-kumo-fill text-kumo-subtle"
										>
											<Plugs size={18} />
										</span>
									)}
									<div className="grid min-w-0 flex-1 gap-1">
										<Text
											as="h3"
											role="body"
											tone="strong"
											weight="medium"
											className="m-0 line-clamp-2 wrap-anywhere"
											title={source.name}
										>
											{source.name}
										</Text>
										<Text
											as="p"
											role="label"
											tone="secondary"
											className="m-0 truncate"
											title={sourceOrigin(source, providerName)}
										>
											{sourceOrigin(source, providerName)}
										</Text>
										{source.connectionScope === "user" &&
										source.personalOwnerUserId ? (
											<WorkspacePersonalAccess
												workspaceId={workspaceId}
												resource={source}
											/>
										) : null}
										{source.connectionScope === "tenant" &&
										source.resourceType === "account" &&
										source.providerAccess?.canWrite !== false ? (
											<WorkspaceStandingAccess
												workspaceId={workspaceId}
												resourceId={source.id}
											/>
										) : null}
										{health ? (
											<Text
												as="p"
												role="label"
												tone={health.tone}
												className="m-0 line-clamp-3"
												title={health.text}
												data-workspace-source-health={health.tone}
											>
												{health.text}
											</Text>
										) : null}
									</div>
								</div>
								<div className="mt-auto flex min-w-0 items-center justify-between gap-2">
									<Badge className="shrink-0" variant="secondary">
										{sourceTypeLabel(source.resourceType)}
									</Badge>
									{target?.kind === "file" ? (
										<Button
											size="sm"
											variant="ghost"
											aria-label={`Open ${source.name}`}
											disabled={busy === source.id}
											onClick={() => void openFile(source)}
										>
											Open
										</Button>
									) : target?.kind === "output" ? (
										<Button
											size="sm"
											variant="ghost"
											aria-label={`Open ${source.name}`}
											onClick={() => onOpenOutput(target.outputId)}
										>
											Open
										</Button>
									) : target?.kind === "link" ? (
										<Button
											size="sm"
											variant="ghost"
											aria-label={
												outsideHost
													? `Open ${source.name} on ${outsideHost}`
													: `Open ${source.name}`
											}
											title={
												outsideHost
													? `Opens ${outsideHost} in a new tab`
													: "Opens this app's connection in Tedix"
											}
											render={
												target.external ? (
													<a
														href={target.href}
														target="_blank"
														rel="noreferrer"
													/>
												) : (
													<a href={target.href} />
												)
											}
										>
											Open
											{target.external ? (
												<ArrowSquareOut aria-hidden size={14} />
											) : null}
										</Button>
									) : null}
									{isRemovable(source) ? (
										<Button
											size="sm"
											variant="ghost"
											aria-label={`Remove ${source.name}`}
											disabled={busy === source.id}
											onClick={() => {
												setError(null);
												setRemoving(source);
												setRemoveOpen(true);
											}}
										>
											Remove
										</Button>
									) : null}
								</div>
							</Surface>
						</li>
					);
				})}
			</ul>
			{error && !removeOpen ? (
				<p role="alert" className="m-0 type-tedix-label text-kumo-danger">
					{error}
				</p>
			) : null}
			<ConfirmDialog
				open={removeOpen}
				onOpenChange={(open) => {
					setRemoveOpen(open);
					if (!open) setError(null);
				}}
				title={`Remove “${removing?.name ?? ""}”?`}
				description={
					removing && isAppConnectionSource(removing)
						? "This stops the workspace's skills from using this app. The app stays connected."
						: "This removes the file from this workspace's connected sources."
				}
				confirmLabel="Remove"
				pendingLabel="Removing…"
				retryLabel="Try again"
				destructive
				isPending={removing !== null && busy === removing.id}
				error={error}
				onConfirm={() => removing && void removeSource(removing)}
			/>
		</>
	);
}
