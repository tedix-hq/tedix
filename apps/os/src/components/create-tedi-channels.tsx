/** Launch Tedi — connection select and Telegram settings. */

import { ShieldWarning } from "@phosphor-icons/react";
import { ChannelTestButton } from "@/components/create-tedi-readiness";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { FormField } from "@/components/kumo/forms/form-field";
import { Label } from "@/components/kumo/label";
import { SelectItem } from "@/components/kumo/select";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import { Surface } from "@/components/kumo/surface";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import type {
	CreateTediChannel,
	CreateTediForm,
	LaunchState,
	TelegramDmPolicy,
	TelegramGroupPolicy,
	TestableChannel,
	ValidationResult,
} from "@/components/create-tedi-form";

export { CreateTediReadiness } from "@/components/create-tedi-readiness";

const CHANNEL_OPTIONS: Array<{ value: CreateTediChannel; label: string }> = [
	{ value: "telegram", label: "Telegram" },
	{ value: "webchat", label: "Webchat only" },
	{ value: "none", label: "Connect later" },
];

const TELEGRAM_DM_POLICY_OPTIONS: Array<{
	value: TelegramDmPolicy;
	label: string;
}> = [
	{ value: "pairing", label: "Pairing (recommended)" },
	{ value: "open", label: "Open DMs" },
	{ value: "disabled", label: "Disable DMs" },
];

const TELEGRAM_GROUP_POLICY_OPTIONS: Array<{
	value: TelegramGroupPolicy;
	label: string;
}> = [
	{ value: "open", label: "Open in groups" },
	{ value: "allowlist", label: "Allowlist only" },
	{ value: "disabled", label: "Disable groups" },
];

export function CreateTediChannelSelect({
	form,
	onChannelChange,
}: {
	form: CreateTediForm;
	onChannelChange: (channel: CreateTediChannel) => void;
}) {
	return (
		<div className="min-w-0">
			<FormField
				form={form}
				name="channel"
				label="Connection"
				description="Connect a channel now or launch without one."
			>
				{(field, meta) => (
					<FormSelect
						field={field}
						{...meta}
						items={CHANNEL_OPTIONS}
						onValueChange={(value) =>
							onChannelChange(value as CreateTediChannel)
						}
					>
						{CHANNEL_OPTIONS.map((option) => (
							<SelectItem key={option.value} value={option.value}>
								{option.label}
							</SelectItem>
						))}
					</FormSelect>
				)}
			</FormField>
		</div>
	);
}

export function CreateTediChannelFields({
	form,
	state,
	validation,
	isTesting,
	parsedTelegramAllowlist,
	invalidTelegramAllowlist,
	onTest,
	onTokenChange,
}: {
	form: CreateTediForm;
	state: LaunchState;
	validation: ValidationResult | undefined;
	isTesting: boolean;
	parsedTelegramAllowlist: string[];
	invalidTelegramAllowlist: string[];
	onTest: (channel: TestableChannel, token: string) => void;
	onTokenChange: () => void;
}) {
	return (
		<>
			{state.channel === "telegram" ? (
				<Surface className="space-y-4 p-4">
					<div className="space-y-2">
						<FormField
							form={form}
							name="telegramBotToken"
							label="Telegram bot token"
							description="Required for immediate Telegram connectivity."
						>
							{(field, meta) => (
								<SensitiveInput
									id={meta.id}
									aria-labelledby={`${meta.id}-label`}
									aria-invalid={meta.invalid || undefined}
									aria-describedby={meta.descriptionId}
									aria-errormessage={meta.errorId}
									value={field.state.value}
									onValueChange={(value) => {
										field.handleChange(value);
										onTokenChange();
									}}
									placeholder="123456:ABC-DEF..."
									className="font-mono"
								/>
							)}
						</FormField>
						<ChannelTestButton
							channel="telegram"
							token={state.telegramBotToken}
							result={validation}
							isLoading={isTesting}
							onTest={onTest}
						/>
					</div>

					<div className="grid items-start gap-4 md:grid-cols-2">
						<FormField
							form={form}
							name="telegramDmPolicy"
							label="DM access"
							description={
								state.telegramDmPolicy === "pairing"
									? "Users must DM the bot and wait for you to approve their pairing request."
									: state.telegramDmPolicy === "open"
										? "Anyone who finds the bot can start chatting with your tedi."
										: "Direct messages are disabled until you change this later."
							}
						>
							{(field, meta) => (
								<FormSelect
									field={field}
									{...meta}
									items={TELEGRAM_DM_POLICY_OPTIONS}
								>
									{TELEGRAM_DM_POLICY_OPTIONS.map((option) => (
										<SelectItem key={option.value} value={option.value}>
											{option.label}
										</SelectItem>
									))}
								</FormSelect>
							)}
						</FormField>

						<FormField
							form={form}
							name="telegramGroupPolicy"
							label="Group access"
							description={
								state.telegramGroupPolicy === "open"
									? "Anyone in a group can interact with the tedi."
									: state.telegramGroupPolicy === "allowlist"
										? "Only listed Telegram user IDs can use the tedi in groups."
										: "The tedi ignores Telegram groups."
							}
						>
							{(field, meta) => (
								<FormSelect
									field={field}
									{...meta}
									items={TELEGRAM_GROUP_POLICY_OPTIONS}
								>
									{TELEGRAM_GROUP_POLICY_OPTIONS.map((option) => (
										<SelectItem key={option.value} value={option.value}>
											{option.label}
										</SelectItem>
									))}
								</FormSelect>
							)}
						</FormField>
					</div>

					<Surface className="flex items-center justify-between gap-4 px-3 py-2">
						<div>
							<Label htmlFor="telegram-require-mention" className="font-medium">
								Require @mention in groups
							</Label>
							<Text role="label" tone="secondary">
								Recommended for busy chats and safer launch defaults.
							</Text>
						</div>
						<Switch
							id="telegram-require-mention"
							checked={state.telegramRequireMention}
							onCheckedChange={(checked) =>
								form.setFieldValue("telegramRequireMention", checked)
							}
							size="sm"
						/>
					</Surface>

					{!state.telegramRequireMention &&
					state.telegramGroupPolicy !== "disabled" ? (
						<Alert variant="warning">
							<ShieldWarning aria-hidden />
							<AlertTitle>Telegram privacy mode required</AlertTitle>
							<AlertDescription>
								For the bot to see full group traffic, disable privacy mode in
								@BotFather or make the bot a group admin, then re-add it to the
								group.
							</AlertDescription>
						</Alert>
					) : null}

					{state.telegramGroupPolicy === "allowlist" ? (
						<div className="space-y-1">
							<FormField
								form={form}
								name="telegramGroupAllowFrom"
								label="Allowed Telegram user IDs"
								description="Enter one numeric Telegram user ID per line. Required when group access uses allowlist."
							>
								{(field, meta) => (
									<FormTextarea
										field={field}
										{...meta}
										placeholder={"123456789\n987654321"}
										rows={3}
										className="font-mono"
									/>
								)}
							</FormField>
							<div className="space-y-1 text-kumo-subtle type-tedix-label">
								<p>Parsed IDs: {parsedTelegramAllowlist.length}</p>
								{invalidTelegramAllowlist.length > 0 ? (
									<Text role="label" tone="error">
										Invalid entries: {invalidTelegramAllowlist.join(", ")}
									</Text>
								) : null}
							</div>
						</div>
					) : null}
				</Surface>
			) : null}

			{state.channel === "webchat" ? (
				<Text role="body" tone="secondary">
					No extra secrets needed — the tedi launches with built-in webchat
					only.
				</Text>
			) : null}

			{state.channel === "none" ? (
				<Text role="body" tone="secondary">
					Launch now with no channel token. You can connect Telegram or pair
					devices later.
				</Text>
			) : null}
		</>
	);
}
