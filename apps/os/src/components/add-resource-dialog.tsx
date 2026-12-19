import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import * as z from "zod";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Alert } from "@/components/kumo/alert";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import type { ResourceConnection } from "./resource-list";

const resourceReferenceSchema = z
	.object({
		providerKey: z.string().min(1, "Choose a connected app."),
		resourceType: z.string().trim().min(1, "Enter a resource type."),
		providerResourceId: z
			.string()
			.trim()
			.min(1, "Enter the ID from the connected app."),
		driveAccess: z.enum(["read", "write"]).default("read"),
		githubFullName: z.string().trim(),
		githubInstallationId: z.string().trim(),
		name: z.string().trim().min(1, "Enter a name."),
	})
	.superRefine((value, context) => {
		if (
			!value.providerKey.startsWith("github:") ||
			value.resourceType !== "repository"
		)
			return;
		if (
			value.githubFullName &&
			!/^[-A-Za-z0-9_.]+\/[-A-Za-z0-9_.]+$/.test(value.githubFullName)
		)
			context.addIssue({
				code: "custom",
				path: ["githubFullName"],
				message: "Use owner/repository.",
			});
		if (
			value.githubInstallationId &&
			!/^[1-9]\d*$/.test(value.githubInstallationId)
		)
			context.addIssue({
				code: "custom",
				path: ["githubInstallationId"],
				message: "Enter a positive installation ID.",
			});
		if (Boolean(value.githubFullName) !== Boolean(value.githubInstallationId))
			context.addIssue({
				code: "custom",
				path: ["githubInstallationId"],
				message:
					"Add both the repository name and installation ID, or leave both empty.",
			});
	});

export function AddResourceDialog({
	workspaceId,
	open,
	setOpen,
	connections,
	connectionsLoaded,
	refresh,
}: {
	workspaceId: string;
	open: boolean;
	setOpen: (open: boolean) => void;
	connections: ResourceConnection[];
	connectionsLoaded: boolean;
	refresh: () => Promise<void>;
}) {
	const [customType, setCustomType] = useState(false);
	const create = useMutation({
		mutationFn: (value: z.output<typeof resourceReferenceSchema>) => {
			const selectedConnection = connections.find(
				(connection) =>
					`${connection.appId}:${connection.tokenScope}:${connection.connectionInstanceId ?? ""}` ===
					value.providerKey,
			);
			if (!selectedConnection) throw new Error("Choose a connected app.");
			if (
				selectedConnection.tokenScope === "user" &&
				!selectedConnection.connectionInstanceId
			)
				throw new Error(
					"The exact personal account could not be verified. Check Connections first.",
				);
			return osApi.osWorkspaces.resources.create({
				workspaceId,
				selection: {
					providerId: selectedConnection.appId,
					connectionScope: selectedConnection.tokenScope,
					connectionInstanceId: selectedConnection.connectionInstanceId,
					...(selectedConnection.appId === "google-drive"
						? {
								providerAccess: {
									canRead: true as const,
									canWrite: value.driveAccess === "write",
								},
							}
						: {}),
					resourceType: value.resourceType,
					providerResourceId: value.providerResourceId,
					name: value.name,
					metadata:
						selectedConnection.appId === "github" &&
						value.resourceType === "repository" &&
						value.githubFullName &&
						value.githubInstallationId
							? {
									githubFullName: value.githubFullName,
									githubInstallationId: Number(value.githubInstallationId),
								}
							: {},
				},
			});
		},
		onSuccess: async () => {
			await refresh();
			setOpen(false);
			setCustomType(false);
			form.reset();
		},
	});
	const form = useZodForm({
		schema: resourceReferenceSchema,
		defaultValues: {
			providerKey: "",
			resourceType: "",
			providerResourceId: "",
			driveAccess: "read",
			githubFullName: "",
			githubInstallationId: "",
			name: "",
		},
		onSubmit: ({ value }) => create.mutate(value),
	});
	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogContent size="base">
				<DialogHeader>
					<DialogTitle>Attach resource</DialogTitle>
					<DialogDescription>
						Choose an app and add the resource you want to use. Workers still
						need permission and approval before using it.
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-3"
					onSubmit={(event) => {
						event.preventDefault();
						void form.handleSubmit();
					}}
				>
					<FormField form={form} name="providerKey" label="Connected app">
						{(field, meta) => (
							<FormSelect
								field={field}
								{...meta}
								placeholder="Choose a connected app"
								items={connections.map((connection) => ({
									value: `${connection.appId}:${connection.tokenScope}:${connection.connectionInstanceId ?? ""}`,
									label: `${connection.providerName} · ${connection.instanceLabel ?? (connection.tokenScope === "tenant" ? "Shared account" : "Your account")}`,
								}))}
							>
								{connections.map((connection) => (
									<SelectItem
										key={`${connection.appId}:${connection.tokenScope}:${connection.connectionInstanceId ?? ""}`}
										value={`${connection.appId}:${connection.tokenScope}:${connection.connectionInstanceId ?? ""}`}
									>
										{connection.providerName} ·{" "}
										{connection.instanceLabel ??
											(connection.tokenScope === "tenant"
												? "Shared account"
												: "Your account")}
									</SelectItem>
								))}
							</FormSelect>
						)}
					</FormField>
					{connectionsLoaded && connections.length === 0 ? (
						<Text as="p" role="label" tone="secondary" className="m-0">
							No connected apps are available. Connect one in{" "}
							<Link href="/admin/connections">Connections</Link> first.
						</Text>
					) : null}
					<FormField
						form={form}
						name="resourceType"
						label="What are you attaching?"
					>
						{(field, meta) =>
							customType ? (
								<div className="grid gap-2">
									<FormInput
										field={field}
										{...meta}
										placeholder="Type supplied by the app"
									/>
									<Button
										type="button"
										variant="ghost"
										size="sm"
										onClick={() => {
											setCustomType(false);
											field.handleChange("");
										}}
									>
										Choose a common type
									</Button>
								</div>
							) : (
								<Select
									items={[
										{ value: "file", label: "Drive file" },
										{ value: "folder", label: "Drive folder" },
										{ value: "document", label: "Document" },
										{ value: "spreadsheet", label: "Spreadsheet" },
										{ value: "repository", label: "Code repository" },
										{ value: "research_account", label: "Research account" },
										{ value: "custom", label: "Other resource" },
									]}
									value={field.state.value}
									onValueChange={(value) => {
										form.setFieldValue("githubFullName", "");
										form.setFieldValue("githubInstallationId", "");
										if (value === "custom") {
											setCustomType(true);
											field.handleChange("");
										} else field.handleChange(value ?? "");
									}}
								>
									<SelectTrigger
										id={meta.id}
										aria-labelledby={`${meta.id}-label`}
										aria-describedby={meta.errorId}
										aria-invalid={meta.invalid || undefined}
									>
										<SelectValue placeholder="Choose a resource type" />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="file">Drive file</SelectItem>
										<SelectItem value="folder">Drive folder</SelectItem>
										<SelectItem value="document">Document</SelectItem>
										<SelectItem value="spreadsheet">Spreadsheet</SelectItem>
										<SelectItem value="repository">Code repository</SelectItem>
										<SelectItem value="research_account">
											Research account
										</SelectItem>
										<SelectItem value="custom">Other resource</SelectItem>
									</SelectContent>
								</Select>
							)
						}
					</FormField>
					<form.Subscribe selector={(state) => state.values.providerKey}>
						{(providerKey) =>
							providerKey.startsWith("google-drive:") ? (
								<FormField
									form={form}
									name="driveAccess"
									label="Drive access"
									description="Read-only is the default. Read and write still requires provider permission and approval for changes."
								>
									{(field, meta) => (
										<FormSelect
											field={field}
											{...meta}
											items={[
												{ value: "read", label: "Read-only" },
												{ value: "write", label: "Read and write" },
											]}
										>
											<SelectItem value="read">Read-only</SelectItem>
											<SelectItem value="write">Read and write</SelectItem>
										</FormSelect>
									)}
								</FormField>
							) : null
						}
					</form.Subscribe>
					<FormField
						form={form}
						name="providerResourceId"
						label="Resource ID"
						description="Copy the resource’s ID from the connected app. A name or web address cannot replace it."
					>
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								placeholder="ID from the app"
							/>
						)}
					</FormField>
					<form.Subscribe
						selector={(state) => [
							state.values.providerKey,
							state.values.resourceType,
						]}
					>
						{([providerKey, resourceType]) =>
							providerKey?.startsWith("github:") &&
							resourceType === "repository" ? (
								<Collapsible className="type-tedix-control">
									<CollapsibleDefaultTrigger className="group/disclosure">
										Repository work setup (optional)
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent keepMounted>
										<div className="grid gap-3">
											<Text as="p" role="label" tone="secondary">
												To start repository work, add both values from your
												GitHub App settings.
											</Text>
											<FormField
												form={form}
												name="githubFullName"
												label="Repository name"
											>
												{(field, meta) => (
													<FormInput
														field={field}
														{...meta}
														placeholder="tedix-hq/tedix"
													/>
												)}
											</FormField>
											<FormField
												form={form}
												name="githubInstallationId"
												label="GitHub App installation ID"
											>
												{(field, meta) => (
													<FormInput
														field={field}
														{...meta}
														inputMode="numeric"
													/>
												)}
											</FormField>
										</div>
									</CollapsibleDefaultContent>
								</Collapsible>
							) : null
						}
					</form.Subscribe>
					<FormField form={form} name="name" label="Name in this workspace">
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								placeholder="e.g. Research account"
							/>
						)}
					</FormField>
					{create.isError ? (
						<Alert
							variant="destructive"
							description={errorMessage(
								create.error,
								"The resource could not be attached.",
							)}
						/>
					) : null}
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setOpen(false)}
						>
							Cancel
						</Button>
						<Button type="submit" disabled={create.isPending}>
							Attach resource
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
