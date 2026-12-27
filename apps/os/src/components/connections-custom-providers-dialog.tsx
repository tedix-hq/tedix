/**
 * Manage the custom MCP servers an organization added. Admins can rename one,
 * change its description or logo, or delete it after confirming. Built-in
 * providers are not listed here, so they have no delete control.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Empty } from "@/components/kumo/empty";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";

type CustomProvider = {
	appId: string;
	name: string;
	description: string | null;
	logoUrl: string | null;
	ownedByOrg?: boolean;
};

export function CustomProvidersDialog({
	open,
	providers,
	onClose,
}: {
	open: boolean;
	providers: CustomProvider[];
	onClose: () => void;
}) {
	const custom = providers.filter((provider) => provider.ownedByOrg);
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Servers you added</DialogTitle>
					<DialogDescription>
						MCP servers your organization added to connect a service Tedix does
						not include. Rename or delete them here. Built-in services are
						managed by Tedix and are not listed.
					</DialogDescription>
				</DialogHeader>
				{custom.length === 0 ? (
					<Empty
						appearance="quiet"
						title="Your organization has not added a server yet"
						description="To add one, choose Add MCP server on the Connections page."
					/>
				) : (
					<ul className="space-y-2">
						{custom.map((provider) => (
							<CustomProviderRow key={provider.appId} provider={provider} />
						))}
					</ul>
				)}
				<DialogFooter>
					<Button variant="outline" onClick={onClose}>
						Close
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function CustomProviderRow({ provider }: { provider: CustomProvider }) {
	const queryClient = useQueryClient();
	const [action, setAction] = useState<"edit" | "delete" | null>(null);
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [logo, setLogo] = useState("");
	const onSuccess = () => {
		setAction(null);
		void queryClient.invalidateQueries({ queryKey: osQueryKeys.connections() });
	};
	const save = useMutation({
		mutationFn: () =>
			osApi.connections.updateProviderMetadata({
				appId: provider.appId,
				name: name.trim(),
				description: description.trim(),
				logo: logo.trim() || null,
			}),
		onSuccess,
	});
	const remove = useMutation({
		mutationFn: () =>
			osApi.connections.deleteProvider({
				appId: provider.appId,
				confirmDestructive: true,
			}),
		onSuccess,
	});
	const canSave = Boolean(name.trim()) && !save.isPending;

	return (
		<li
			className="flex flex-wrap items-center justify-between gap-2 type-tedix-body"
			data-custom-provider={provider.appId}
		>
			<span className="wrap-anywhere">{provider.name}</span>
			<span className="flex gap-2">
				<Button
					variant="outline"
					size="sm"
					aria-label={`Edit ${provider.name}`}
					onClick={() => {
						setName(provider.name);
						setDescription(provider.description ?? "");
						setLogo(provider.logoUrl ?? "");
						save.reset();
						setAction("edit");
					}}
				>
					Edit
				</Button>
				<Button
					variant="outline"
					size="sm"
					aria-label={`Delete ${provider.name}`}
					onClick={() => {
						remove.reset();
						setAction("delete");
					}}
				>
					Delete
				</Button>
			</span>
			<Dialog
				open={action === "edit"}
				onOpenChange={(next) => {
					if (!next && !save.isPending) setAction(null);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Edit server</DialogTitle>
						<DialogDescription>
							Change how {provider.name} appears in Connections.
						</DialogDescription>
					</DialogHeader>
					<form
						className="space-y-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (canSave) save.mutate();
						}}
					>
						<Input
							label="Name"
							name="name"
							maxLength={100}
							value={name}
							onChange={(event) => setName(event.target.value)}
						/>
						<Input
							label="Description"
							name="description"
							maxLength={254}
							value={description}
							onChange={(event) => setDescription(event.target.value)}
						/>
						<Input
							label="Link to a logo image (optional)"
							type="url"
							name="logo"
							value={logo}
							onChange={(event) => setLogo(event.target.value)}
						/>
						{save.isError && (
							<Alert variant="destructive">
								<AlertDescription data-custom-provider-error>
									{errorMessage(
										save.error,
										"Could not save your changes. Try again.",
									)}
								</AlertDescription>
							</Alert>
						)}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={save.isPending}
								onClick={() => setAction(null)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								loading={save.isPending}
								disabled={!canSave}
							>
								Save changes
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
			<ConfirmDialog
				open={action === "delete"}
				onOpenChange={(next) => {
					if (!next) setAction(null);
				}}
				title={`Delete ${provider.name}?`}
				description="Every account connected through this server is removed, and apps that use it stop working until you add it again. This cannot be undone."
				destructive
				confirmLabel="Delete server"
				pendingLabel="Deleting server…"
				isPending={remove.isPending}
				error={remove.error}
				onConfirm={() => remove.mutate()}
			/>
		</li>
	);
}
