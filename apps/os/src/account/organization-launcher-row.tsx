import {
	ArrowRight,
	Browser,
	type Icon,
	PlugsConnected,
} from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { InlineCopyText } from "@/components/kumo/clipboard-text";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import { osApi } from "@/lib/api";
import { EntityAvatar } from "@/shared/entity-avatar";
import { resolveOsPlatformDomain } from "@/shared/os-tenant";
import {
	buildTenantOsUrl,
	type DirectorySurface,
	displayHost,
	type LauncherWorkspace,
} from "./launcher-routing";
import { LeaveOrganizationAction } from "./leave-organization-action";

/** Divided-collection row rhythm, shared by the enabled and provisioning rows. */
const WORKSPACE_ROW =
	"group/row flex min-h-15 items-center gap-2 px-2 py-1.5 max-[460px]:min-h-17 max-[460px]:px-1";

/**
 * Presentation metadata per surface. The directory owns provisioning and
 * canonical URLs; the launcher owns only how each surface is labeled and which
 * ones route out (os) versus copy (mcp).
 */
const SURFACE_META: Record<
	DirectorySurface,
	{ label: string; description: string; Icon: Icon }
> = {
	os: { label: "OS", description: "Working interface", Icon: Browser },
	mcp: {
		label: "MCP gateway",
		description: "Copy to connect your tools",
		Icon: PlugsConnected,
	},
};

/** Copy an MCP gateway endpoint; Kumo shows the confirmation. */
function CopySurfaceEntry({ value }: { value: string }) {
	const meta = SURFACE_META.mcp;
	return (
		<WithTooltip label={`${meta.label}: ${displayHost(value)}`}>
			<InlineCopyText
				value={value}
				labels={{
					copyAction: "Copy MCP gateway",
					copied: "MCP gateway copied",
				}}
				className="h-8 min-w-8 justify-center rounded-md px-1.5 hover:bg-kumo-tint"
			>
				<meta.Icon size={16} aria-hidden="true" />
			</InlineCopyText>
		</WithTooltip>
	);
}

/** A session route-out anchor: the tenant surface starts its own session on arrival. */
function RouteSurfaceEntry({
	surface,
	href,
}: {
	surface: DirectorySurface;
	href: string;
}) {
	const meta = SURFACE_META[surface];
	return (
		<WithTooltip label={`${meta.label}: ${displayHost(href)}`}>
			<Button
				aria-label={`Open ${meta.label}`}
				render={<a href={href} />}
				size="icon-sm"
				variant="ghost"
			>
				<meta.Icon size={16} aria-hidden="true" />
			</Button>
		</WithTooltip>
	);
}

function EnableOrganizationOs({ workspace }: { workspace: LauncherWorkspace }) {
	const [openUrl, setOpenUrl] = useState<string | null>(null);
	const enable = useMutation({
		mutationFn: () =>
			osApi.organizations.completeOsOnboarding({
				organizationId: workspace.organizationId,
				name: workspace.name,
				slug: workspace.slug,
			}),
		onSuccess: (updated) => {
			const target = buildTenantOsUrl(
				updated.slug,
				resolveOsPlatformDomain(window.location.hostname),
			);
			if (target) {
				setOpenUrl(target);
				window.location.assign(target);
			}
		},
	});
	return (
		<div className="grid gap-2">
			{openUrl ? (
				<Button render={<a href={openUrl} />} size="sm">
					Open in Tedix OS
				</Button>
			) : (
				<Button
					size="sm"
					disabled={enable.isPending}
					loading={enable.isPending}
					onClick={() => enable.mutate()}
				>
					{enable.isPending ? "Opening…" : "Open in Tedix OS"}
				</Button>
			)}
			{enable.isError ? (
				<Text role="label" tone="secondary" aria-live="polite">
					Could not enable Tedix OS. Please try again.
				</Text>
			) : null}
		</div>
	);
}

export function OrganizationLauncherRow({
	workspace,
	onOpen,
	onLeft,
}: {
	workspace: LauncherWorkspace;
	onOpen: (organizationId: string) => void;
	onLeft?: () => void;
}) {
	const disabled = !workspace.provisioned;
	const osSurface = workspace.surfaces.find(
		(entry) => entry.surface === "os" && entry.href,
	);
	const secondarySurfaces = workspace.surfaces.filter(
		(entry) => entry.surface !== "os",
	);
	const identity = (
		<>
			<EntityAvatar
				id={workspace.organizationId}
				image={workspace.logoUrl}
				name={workspace.name}
				kind="workspace"
				className="size-8 shrink-0 rounded-md"
			/>
			<Text
				as="span"
				role="body"
				weight="medium"
				className="min-w-0 flex-1 text-left wrap-anywhere"
			>
				{workspace.name}
			</Text>
		</>
	);
	return (
		<div
			className={`${WORKSPACE_ROW} ${
				disabled
					? "bg-kumo-tint opacity-70 max-[460px]:flex-wrap"
					: "bg-kumo-base focus-within:bg-kumo-tint hover:bg-kumo-tint max-[460px]:flex-wrap"
			}`}
		>
			{osSurface?.href ? (
				<Button
					aria-label={`Open ${workspace.name}`}
					className="min-w-0 flex-1 justify-start gap-3 self-stretch px-2 font-normal!"
					multiline
					render={
						<a
							data-workspace-link
							href={osSurface.href}
							onClick={() => onOpen(workspace.organizationId)}
						/>
					}
					variant="ghost"
				>
					{identity}
					<span className="flex shrink-0 items-center gap-1 type-tedix-control font-medium">
						Open <ArrowRight size={16} aria-hidden="true" />
					</span>
				</Button>
			) : (
				<div className="flex min-w-0 flex-1 items-center gap-3 px-2 py-1.5 max-[460px]:basis-full">
					{identity}
				</div>
			)}
			{disabled ? (
				<div className="flex items-center gap-0.5">
					<Badge variant="secondary">Setting up</Badge>
				</div>
			) : secondarySurfaces.length > 0 ? (
				<div className="flex items-center gap-0.5 transition-opacity motion-reduce:transition-none pointer-fine:opacity-0 pointer-fine:group-focus-within/row:opacity-100 pointer-fine:group-hover/row:opacity-100">
					{secondarySurfaces.map((entry) =>
						entry.surface === "mcp" && entry.copyValue ? (
							<CopySurfaceEntry key={entry.surface} value={entry.copyValue} />
						) : entry.href ? (
							<RouteSurfaceEntry
								key={entry.surface}
								surface={entry.surface}
								href={entry.href}
							/>
						) : null,
					)}
				</div>
			) : null}
			{!disabled && !osSurface && workspace.canEnableOs ? (
				<EnableOrganizationOs workspace={workspace} />
			) : null}
			{disabled ? (
				<Text role="label" tone="secondary" className="max-w-65 px-2">
					This organization is still being set up.
				</Text>
			) : !osSurface &&
			  !workspace.canEnableOs &&
			  secondarySurfaces.length === 0 ? (
				<Text role="label" tone="secondary" className="max-w-65 px-2">
					Nothing to open yet.
				</Text>
			) : null}
			{onLeft ? (
				<LeaveOrganizationAction
					organizationId={workspace.organizationId}
					organizationName={workspace.name}
					organizationSlug={workspace.slug}
					onLeft={onLeft}
				/>
			) : null}
		</div>
	);
}
