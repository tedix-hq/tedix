import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { App } from "@tedix/api-contract/schemas/app";
import {
	JsonValueSchema,
	type JsonValue,
} from "@tedix/api-contract/schemas/common";
import { useState } from "react";
import * as z from "zod";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Label } from "@/components/kumo/label";
import { SettingsSection } from "@/components/kumo/page";
import { TableCell, TableHead, TableRow } from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { sentenceCase } from "@/lib/format";
import {
	appConfigVersionsQueryOptions,
	appDetailQueryOptions,
	appEffectiveConfigQueryOptions,
} from "@/lib/query-options/apps";
import { errorMessage } from "@/lib/orpc-error";
import {
	AppTabError,
	AppTabLoading,
	AppTabTable,
} from "./app-detail-tab-shared";

type VersionAction =
	| { type: "create"; config: Record<string, JsonValue> }
	| { type: "publish" | "activate"; versionId: string };

const configSchema = z.record(z.string(), JsonValueSchema);

export function AppConfigVersions({
	app,
	canManage,
}: {
	app: Pick<App, "id" | "activeConfigVersionId">;
	canManage: boolean;
}) {
	const options = appConfigVersionsQueryOptions(app.id);
	const versions = useQuery(options);
	const client = useQueryClient();
	const rows = versions.data ?? [];
	const [draftOpen, setDraftOpen] = useState(false);
	const [draftText, setDraftText] = useState("{}");
	const [draftError, setDraftError] = useState(false);
	const changeVersion = useMutation({
		mutationFn: (action: VersionAction) => {
			const appId = app.id;
			if (action.type === "create") {
				return osApi.apps.createConfigVersion({ appId, config: action.config });
			}
			const input = { appId, versionId: action.versionId };
			return action.type === "publish"
				? osApi.apps.publishConfigVersion(input)
				: osApi.apps.activateConfigVersion(input);
		},
		onSuccess: async (_version, action) => {
			if (action.type === "create") setDraftOpen(false);
			toast.success(
				action.type === "create"
					? "Draft saved"
					: action.type === "publish"
						? "Version published"
						: "This version is now in use",
			);
			await Promise.all([
				client.invalidateQueries({ queryKey: options.queryKey, exact: true }),
				client.invalidateQueries({
					queryKey: appDetailQueryOptions(app.id).queryKey,
					exact: true,
				}),
				action.type === "activate" &&
					client.invalidateQueries({
						queryKey: appEffectiveConfigQueryOptions(app.id).queryKey,
						exact: true,
					}),
			]);
		},
		onError: (error) =>
			toast.error(
				errorMessage(error, "Could not change this version. Try again."),
			),
	});
	const actionsDisabled =
		!canManage || changeVersion.isPending || !versions.isSuccess;

	return (
		<SettingsSection
			id="app-settings-config-versions"
			heading="Saved versions"
			headingId="app-config-versions-heading"
			description="Each version holds changes to this app's settings. Publish a draft when it is ready, then choose which published version the app uses."
		>
			{canManage && (
				<div>
					<Button
						variant="secondary"
						disabled={actionsDisabled}
						onClick={() => {
							const active = rows.find(
								(row) => row.id === app.activeConfigVersionId,
							);
							setDraftText(JSON.stringify(active?.config ?? {}, null, 2));
							setDraftError(false);
							setDraftOpen(true);
						}}
					>
						Draft new settings
					</Button>
				</div>
			)}
			{versions.isPending && <AppTabLoading label="Loading saved versions" />}
			{versions.isError && (
				<AppTabError
					title="Saved versions could not be loaded"
					query={versions}
				>
					{errorMessage(
						versions.error,
						"The saved versions could not be read.",
					)}
				</AppTabError>
			)}
			{versions.isSuccess && rows.length === 0 && (
				<Text as="p" tone="secondary">
					No saved versions yet. The app uses its standard settings.
				</Text>
			)}
			{rows.length > 0 && (
				<AppTabTable
					label="Saved versions"
					headings={
						<>
							<TableHead>Version</TableHead>
							<TableHead>Status</TableHead>
							{canManage && (
								<TableHead className="text-right">Actions</TableHead>
							)}
						</>
					}
				>
					{rows.map((row) => {
						const active = row.id === app.activeConfigVersionId;
						return (
							<TableRow key={row.id}>
								<TableCell>Version {row.version}</TableCell>
								<TableCell>
									<Badge>{sentenceCase(row.status)}</Badge>
									{active && <Badge className="ml-2">In use</Badge>}
								</TableCell>
								{canManage && (
									<TableCell>
										<div className="flex justify-end">
											{row.status === "draft" && (
												<Button
													variant="secondary"
													size="sm"
													aria-label={`Publish version ${row.version}`}
													disabled={actionsDisabled}
													onClick={() =>
														changeVersion.mutate({
															type: "publish",
															versionId: row.id,
														})
													}
												>
													Publish
												</Button>
											)}
											{row.status === "published" && !active && (
												<Button
													variant="secondary"
													size="sm"
													aria-label={`Use version ${row.version}`}
													disabled={actionsDisabled}
													onClick={() =>
														changeVersion.mutate({
															type: "activate",
															versionId: row.id,
														})
													}
												>
													Use this version
												</Button>
											)}
										</div>
									</TableCell>
								)}
							</TableRow>
						);
					})}
				</AppTabTable>
			)}
			<Dialog
				open={canManage && draftOpen}
				onOpenChange={(open) => {
					if (!changeVersion.isPending) setDraftOpen(open);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Draft new settings</DialogTitle>
						<DialogDescription>
							Enter the settings this version changes, written as JSON. For
							example: {'{"theme": "dark"}'}
						</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (actionsDisabled) return;
							try {
								const config = configSchema.parse(JSON.parse(draftText));
								changeVersion.mutate({ type: "create", config });
							} catch {
								setDraftError(true);
							}
						}}
					>
						<div className="grid gap-2">
							<Label htmlFor="app-config-draft-json">Settings (JSON)</Label>
							<Textarea
								id="app-config-draft-json"
								value={draftText}
								rows={6}
								spellCheck={false}
								aria-invalid={draftError}
								aria-describedby={
									draftError ? "app-config-draft-error" : undefined
								}
								disabled={changeVersion.isPending}
								onChange={(event) => {
									setDraftText(event.target.value);
									setDraftError(false);
								}}
							/>
							{draftError && (
								<p
									id="app-config-draft-error"
									role="alert"
									className="type-tedix-caption text-kumo-danger"
								>
									This is not valid JSON. Check the brackets and quotes.
								</p>
							)}
						</div>
						<DialogFooter>
							<Button
								variant="secondary"
								disabled={changeVersion.isPending}
								onClick={() => setDraftOpen(false)}
							>
								Cancel
							</Button>
							<Button type="submit" disabled={actionsDisabled}>
								Save draft
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</SettingsSection>
	);
}
