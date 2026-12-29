import { DotsThree } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { osApi } from "@/lib/api";
import { resolveOsTenant } from "@/shared/os-tenant";
import { OS_LAUNCHER_ORIGIN } from "./launcher-routing";

export function LeaveOrganizationAction({
	organizationId,
	organizationName,
	organizationSlug,
	onLeft,
}: {
	organizationId: string;
	organizationName: string;
	organizationSlug: string;
	onLeft: () => void;
}) {
	const [open, setOpen] = useState(false);
	const preview = useMutation({
		mutationFn: () =>
			osApi.organizations.leaveMembership({ organizationId, confirmed: false }),
	});
	const finish = () => {
		setOpen(false);
		const tenant = resolveOsTenant(window.location.hostname);
		if (tenant.kind === "tenant" && tenant.slug === organizationSlug) {
			window.location.assign(
				new URL("/account/organizations", OS_LAUNCHER_ORIGIN),
			);
		} else {
			onLeft();
		}
	};
	const leave = useMutation({
		mutationFn: () =>
			osApi.organizations.leaveMembership({ organizationId, confirmed: true }),
		onSuccess: (result) => {
			if (result.status === "left") finish();
		},
	});
	const status = leave.data?.status ?? preview.data?.status;
	const providerPending = status === "provider_pending";
	const blocked =
		status === "last_owner"
			? "You’re the last owner. Another person must become an owner before you can leave."
			: status === "personal"
				? "You can’t leave your personal organization. It belongs to your account."
				: null;

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Button
							size="icon-sm"
							variant="ghost"
							aria-label={`More actions for ${organizationName}`}
						/>
					}
				>
					<DotsThree size={20} weight="bold" aria-hidden="true" />
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					<DropdownMenuItem
						variant="destructive"
						onClick={() => {
							preview.reset();
							leave.reset();
							preview.mutate();
							setOpen(true);
						}}
					>
						Leave organization…
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<ConfirmDialog
				open={open}
				onOpenChange={(next) => {
					if (!next && providerPending) finish();
					else setOpen(next);
				}}
				title={`Leave ${organizationName}?`}
				description={
					blocked ??
					(providerPending
						? "You left in Tedix. An organization admin may need to finish removing your access to connected services."
						: "You’ll lose access to this organization’s workspaces, files, and tools. To rejoin, you’ll need a new invitation.")
				}
				error={preview.error ?? leave.error}
				confirmLabel={
					preview.isPending
						? "Checking…"
						: preview.isError
							? "Check again"
							: "Leave organization"
				}
				cancelLabel={blocked || providerPending ? "Close" : "Cancel"}
				pendingLabel="Leaving…"
				destructive
				isPending={leave.isPending}
				confirmDisabled={
					preview.isPending || Boolean(blocked) || providerPending
				}
				onConfirm={() => {
					if (preview.isError) preview.mutate();
					else if (status === "ready") leave.mutate();
				}}
			/>
		</>
	);
}
