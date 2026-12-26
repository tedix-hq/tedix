import { useEffect } from "react";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { SelectItem } from "@/components/kumo/select";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import {
	type LiveChannelsValues,
	type ManagedChannel,
	liveChannelsSchema,
} from "./tedi-settings-channel-values";

/**
 * Plain-language labels for what the runtime actually does with each policy
 * (`apps/tedi-runtime/src/telegram-turn-policy.ts`).
 */
const DM_POLICY_OPTIONS: ReadonlyArray<{
	value: LiveChannelsValues["telegram"]["dmPolicy"];
	label: string;
	help: string;
}> = [
	{
		value: "allowlist",
		label: "Allowlist",
		help: "Only listed users get the tedi's full tool set. Everyone else gets a short reply only: no tools, nothing is learned.",
	},
	{
		value: "open",
		label: "Open",
		help: "Anyone can message. Unverified senders get a short reply only: no tools, nothing is learned.",
	},
	{
		value: "disabled",
		label: "Disabled",
		help: "Direct messages are dropped without a reply.",
	},
];

const GROUP_POLICY_OPTIONS: ReadonlyArray<{
	value: LiveChannelsValues["telegram"]["groupPolicy"];
	label: string;
	help: string;
}> = [
	{
		value: "allowlist",
		label: "Allowlist",
		help: "Only listed group members get the tedi's full tool set. Everyone else gets a short reply only: no tools, nothing is learned.",
	},
	{
		value: "open",
		label: "Open",
		help: "Anyone in a group can message. Unverified senders get a short reply only: no tools, nothing is learned.",
	},
	{
		value: "disabled",
		label: "Disabled",
		help: "Group messages are dropped without a reply.",
	},
];

const ALLOW_FROM_HELP =
	"Enter one numeric Telegram user ID per line. Replace any saved @usernames with user IDs to grant trust.";

function policyHelp<T extends string>(
	options: ReadonlyArray<{ value: T; help: string }>,
	value: T,
): string {
	return options.find((option) => option.value === value)?.help ?? "";
}

export function LiveChannelsForm({
	values,
	canManage,
	canReadSecrets,
	canManageSecrets,
	isSaving,
	isTesting,
	onSave,
	onTest,
}: {
	values: LiveChannelsValues;
	canManage: boolean;
	canReadSecrets: boolean;
	canManageSecrets: boolean;
	isSaving: boolean;
	isTesting: boolean;
	onSave: (value: LiveChannelsValues) => Promise<boolean>;
	onTest: (channel: ManagedChannel, token: string) => void;
}) {
	const form = useZodForm({
		schema: liveChannelsSchema,
		defaultValues: values,
		onSubmit: async ({ value }) => {
			if (await onSave(value)) {
				form.reset({ telegram: { ...value.telegram, botToken: "" } });
			}
		},
	});
	useEffect(() => form.reset(values), [form, values]);

	return (
		<SettingsForm
			onSubmit={(event) => {
				event.preventDefault();
				void form.handleSubmit();
			}}
		>
			{(["telegram"] as const).map((channel) => (
				<Surface key={channel} className="space-y-4 p-4">
					<FormField
						form={form}
						name={`${channel}.enabled`}
						label="Telegram"
						orientation="horizontal"
					>
						{(field, meta) => (
							<Switch
								id={meta.id}
								checked={field.state.value}
								disabled={!canManage}
								onCheckedChange={field.handleChange}
							/>
						)}
					</FormField>
					<FormField
						form={form}
						name={`${channel}.botToken`}
						label="Bot token"
						description={
							canReadSecrets
								? "Leave blank to preserve the current credential."
								: "Credential presence is unknown."
						}
					>
						{(field, meta) => (
							<div className="flex flex-col items-start gap-2 sm:flex-row">
								<div className="w-full min-w-0 sm:flex-1">
									<SensitiveInput
										id={meta.id}
										aria-labelledby={`${meta.id}-label`}
										aria-invalid={meta.invalid || undefined}
										aria-describedby={meta.descriptionId}
										aria-errormessage={meta.errorId}
										placeholder={
											canReadSecrets
												? "Enter a replacement token"
												: "Credential presence unknown"
										}
										disabled={!canManageSecrets}
										value={field.state.value}
										onValueChange={field.handleChange}
									/>
								</div>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={isTesting || !field.state.value}
									onClick={() => onTest(channel, field.state.value)}
								>
									Test token
								</Button>
							</div>
						)}
					</FormField>
					<form.Subscribe
						selector={(state) => ({
							dmPolicy: state.values[channel].dmPolicy,
							groupPolicy: state.values[channel].groupPolicy,
						})}
					>
						{({ dmPolicy, groupPolicy }) => (
							<div className="grid items-start gap-4 sm:grid-cols-2">
								<FormField
									form={form}
									name={`${channel}.dmPolicy`}
									label="Direct messages"
									description={policyHelp(DM_POLICY_OPTIONS, dmPolicy)}
								>
									{(field, meta) => (
										<FormSelect
											field={field}
											{...meta}
											disabled={!canManage}
											items={DM_POLICY_OPTIONS}
										>
											{DM_POLICY_OPTIONS.map((option) => (
												<SelectItem key={option.value} value={option.value}>
													{option.label}
												</SelectItem>
											))}
										</FormSelect>
									)}
								</FormField>
								<FormField
									form={form}
									name={`${channel}.allowFrom`}
									label="Trusted direct-message senders"
									description={ALLOW_FROM_HELP}
								>
									{(field, meta) => (
										<FormTextarea
											field={field}
											{...meta}
											rows={3}
											disabled={!canManage}
										/>
									)}
								</FormField>
								<FormField
									form={form}
									name={`${channel}.groupPolicy`}
									label="Groups"
									description={policyHelp(GROUP_POLICY_OPTIONS, groupPolicy)}
								>
									{(field, meta) => (
										<FormSelect
											field={field}
											{...meta}
											disabled={!canManage}
											items={GROUP_POLICY_OPTIONS}
										>
											{GROUP_POLICY_OPTIONS.map((option) => (
												<SelectItem key={option.value} value={option.value}>
													{option.label}
												</SelectItem>
											))}
										</FormSelect>
									)}
								</FormField>
								<FormField
									form={form}
									name={`${channel}.groupAllowFrom`}
									label="Trusted group members"
									description={ALLOW_FROM_HELP}
								>
									{(field, meta) => (
										<FormTextarea
											field={field}
											{...meta}
											rows={3}
											disabled={!canManage}
										/>
									)}
								</FormField>
								<FormField
									form={form}
									name={`${channel}.requireMention`}
									label="Reply in groups only when mentioned"
									description="On: group messages that do not mention the bot are dropped. Off: the tedi reads every group message."
									orientation="horizontal"
								>
									{(field, meta) => (
										<Switch
											id={meta.id}
											checked={field.state.value}
											disabled={!canManage}
											onCheckedChange={field.handleChange}
										/>
									)}
								</FormField>
							</div>
						)}
					</form.Subscribe>
				</Surface>
			))}
			<Button type="submit" disabled={!canManage || isSaving}>
				Save channels
			</Button>
		</SettingsForm>
	);
}
