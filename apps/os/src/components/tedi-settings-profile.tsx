import { SettingsSection } from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { tediRoleLabel } from "@/lib/tedi-description";
import {
	IdentitySettingsForm,
	RepositorySettingsForm,
} from "./tedi-profile-settings-forms";
import type { TediSettingsEditorProps } from "./tedi-settings-update";

export function TediProfileSettings({
	tedi,
	disabled,
	onSave,
}: TediSettingsEditorProps) {
	return (
		<>
			<SettingsSection heading="Identity & personality">
				<Text as="p" role="body" className="break-words">
					Role: {tediRoleLabel(tedi)}
				</Text>
				<IdentitySettingsForm
					values={{
						displayName: tedi.displayName ?? "",
						personality: tedi.personality ?? "",
						language: tedi.language ?? "en",
						timezone: tedi.timezone ?? "UTC",
					}}
					disabled={disabled}
					onSave={(value) =>
						onSave({
							displayName: value.displayName || null,
							personality: value.personality || null,
							language: value.language,
							timezone: value.timezone,
						})
					}
				/>
			</SettingsSection>
			<SettingsSection heading="Who can use it">
				<div className="flex flex-wrap items-center gap-3">
					<Select
						value={tedi.scope ?? "organization"}
						items={{
							personal: "Only the owner",
							organization: "Everyone in the organization",
						}}
						disabled={disabled}
						onValueChange={(value) =>
							value &&
							value !== tedi.scope &&
							onSave({ scope: value as "personal" | "organization" })
						}
					>
						<SelectTrigger className="w-64" aria-label="Who can use it">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="personal">Only the owner</SelectItem>
							<SelectItem value="organization">
								Everyone in the organization
							</SelectItem>
						</SelectContent>
					</Select>
				</div>
				<Text role="label" tone="secondary">
					{tedi.scope === "personal"
						? "Only the owner can chat with this tedi or pick it in a workspace."
						: "Every member can chat with this tedi and pick it in the workspaces they can open."}{" "}
					Only the owner or an organization admin can change this.
				</Text>
			</SettingsSection>
		</>
	);
}

export function TediRepositorySettings({
	tedi,
	disabled,
	onSave,
}: TediSettingsEditorProps) {
	return (
		<SettingsSection heading="Repository">
			<RepositorySettingsForm
				values={{
					repoUrl: tedi.repoConfig?.repoUrl ?? "",
					repoBranch: tedi.repoConfig?.branch ?? "main",
				}}
				disabled={disabled}
				onSave={(value) =>
					onSave({
						repoConfig: value.repoUrl
							? {
									repoUrl: value.repoUrl,
									branch: value.repoBranch || undefined,
								}
							: null,
					})
				}
			/>
		</SettingsSection>
	);
}
