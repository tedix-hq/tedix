/**
 * Manage the custom MCP servers an organization added. Admins can rename one,
 * change its description or logo, or delete it after confirming. Built-in
 * providers are not listed here, so they have no delete control.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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

type Mode =
	| { kind: "list" }
	| { kind: "edit"; provider: CustomProvider }
	| { kind: "delete"; provider: CustomProvider };

export function CustomProvidersDialog({
	providers,
	onClose,
}: {
	providers: CustomProvider[];
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [mode, setMode] = useState<Mode>({ kind: "list" });
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [logo, setLogo] = useState("");
	const custom = providers.filter((provider) => provider.ownedByOrg);

	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQueryKeys.connections() });
	const save = useMutation({
		mutationFn: (provider: CustomProvider) =>
			osApi.connections.updateProviderMetadata({
				appId: provider.appId,
				name: name.trim(),
				description: description.trim(),
				...(logo.trim() ? { logo: logo.trim() } : {}),
			}),
		onSuccess: () => {
			void refresh();
			setMode({ kind: "list" });
		},
	});
	const remove = useMutation({
		mutationFn: (provider: CustomProvider) =>
			osApi.connections.deleteProvider({
				appId: provider.appId,
				confirmDestructive: true,
			}),
		onSuccess: () => {
			void refresh();
			setMode({ kind: "list" });
		},
	});
	const pending = save.isPending || remove.isPending;

	const startEdit = (provider: CustomProvider) => {
		setName(provider.name);
		setDescription(provider.description ?? "");
		setLogo(provider.logoUrl ?? "");
		save.reset();
		setMode({ kind: "edit", provider });
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
		>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Custom MCP servers</DialogTitle>
					<DialogDescription>
						Servers your organization added. Built-in services are managed by
						Tedix and cannot be changed or deleted here.
					</DialogDescription>
				</DialogHeader>

				{mode.kind === "list" && (
					<ul className="space-y-2">
						{custom.length === 0 && (
							<li className="type-tedix-body">No custom servers yet.</li>
						)}
						{custom.map((provider) => (
							<li
								key={provider.appId}
								className="flex items-center justify-between gap-2 type-tedix-body"
								data-custom-provider={provider.appId}
							>
								<span>{provider.name}</span>
								<span className="flex gap-2">
									<Button variant="outline" onClick={() => startEdit(provider)}>
										Edit
									</Button>
									<Button
										variant="outline"
										onClick={() => {
											remove.reset();
											setMode({ kind: "delete", provider });
										}}
									>
										Delete
									</Button>
								</span>
							</li>
						))}
					</ul>
				)}

				{mode.kind === "edit" && (
					<form
						className="space-y-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (name.trim() && !pending) save.mutate(mode.provider);
						}}
					>
						<label className="block space-y-1 type-tedix-label">
							<span>Name</span>
							<input
								className="w-full rounded border px-2 py-1"
								name="name"
								maxLength={100}
								value={name}
								onChange={(event) => setName(event.target.value)}
							/>
						</label>
						<label className="block space-y-1 type-tedix-label">
							<span>Description</span>
							<input
								className="w-full rounded border px-2 py-1"
								name="description"
								maxLength={254}
								value={description}
								onChange={(event) => setDescription(event.target.value)}
							/>
						</label>
						<label className="block space-y-1 type-tedix-label">
							<span>Logo URL</span>
							<input
								className="w-full rounded border px-2 py-1"
								type="url"
								name="logo"
								value={logo}
								onChange={(event) => setLogo(event.target.value)}
							/>
						</label>
						{save.isError && (
							<Alert variant="destructive">
								<AlertDescription data-custom-provider-error>
									{errorMessage(save.error, "Could not save changes")}
								</AlertDescription>
							</Alert>
						)}
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={pending}
								onClick={() => setMode({ kind: "list" })}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={!name.trim() || pending}>
								Save changes
							</Button>
						</DialogFooter>
					</form>
				)}

				{mode.kind === "delete" && (
					<div className="space-y-4">
						<p className="type-tedix-body">
							Delete {mode.provider.name}? Every account connected through it is
							removed, and apps that use it stop working until you add it again.
							This cannot be undone.
						</p>
						{remove.isError && (
							<Alert variant="destructive">
								<AlertDescription data-custom-provider-error>
									{errorMessage(remove.error, "Could not delete this server")}
								</AlertDescription>
							</Alert>
						)}
						<DialogFooter>
							<Button
								variant="outline"
								disabled={pending}
								onClick={() => setMode({ kind: "list" })}
							>
								Cancel
							</Button>
							<Button
								variant="destructive"
								disabled={pending}
								onClick={() => remove.mutate(mode.provider)}
							>
								Delete server
							</Button>
						</DialogFooter>
					</div>
				)}

				{mode.kind === "list" && (
					<DialogFooter>
						<Button variant="outline" onClick={onClose}>
							Close
						</Button>
					</DialogFooter>
				)}
			</DialogContent>
		</Dialog>
	);
}
