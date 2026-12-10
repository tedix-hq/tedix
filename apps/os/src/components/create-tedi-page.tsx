/** Launch Tedi — Tedix OS fast-path creation flow for new tedis. */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import { Link, useNavigate } from "@tanstack/react-router";
import {
	ArrowsClockwise,
	ChatCircle,
	CheckCircle,
	RocketLaunch,
	ShieldWarning,
	XCircle,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { FormSelect } from "@/components/forms/form-select";
import { FormTextarea } from "@/components/forms/form-textarea";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { toast } from "@/components/kumo/toast";
import { Text } from "@/components/kumo/text";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Label } from "@/components/kumo/label";
import { Loader } from "@/components/kumo/loader";
import {
	Page,
	PageActions,
	PageDescription,
	PageHeader,
	PageHeading,
	PageTitle,
} from "@/components/kumo/page";
import { SelectItem } from "@/components/kumo/select";
import { SensitiveInput } from "@/components/kumo/sensitive-input";
import { Switch } from "@/components/kumo/switch";
import { Surface } from "@/components/kumo/surface";
import { osApi } from "@/lib/api";
import {
	modelCatalogQueryOptions,
	osQuery,
	osQueryKeys,
	tediDetailQueryOptions,
} from "@/lib/os-query-options";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import { initialModelRef, modelsForNewSelection } from "@/lib/model-selection";
import {
	TEDIS_CREATE_DENIED_REASON,
	useCanCreateTedis,
} from "@/lib/tedi-permissions";

export type CreateTediChannel = "none" | "telegram" | "webchat";
type TestableChannel = "telegram";
type TelegramDmPolicy = "pairing" | "open" | "disabled";
type TelegramGroupPolicy = "open" | "allowlist" | "disabled";

type ValidationResult = {
	valid: boolean;
	botUsername?: string;
	botId?: string;
	error?: string;
};

type ValidationState = Partial<Record<TestableChannel, ValidationResult>>;

type TelegramPairingHandoff = {
	tediId: string;
	botUsername?: string;
};

interface LaunchState {
	name: string;
	displayName: string;
	/** Catalog model ref; empty until the catalog resolves an allowed default. */
	model: string;
	channel: CreateTediChannel;
	telegramBotToken: string;
	telegramDmPolicy: TelegramDmPolicy;
	telegramGroupPolicy: TelegramGroupPolicy;
	telegramRequireMention: boolean;
	telegramGroupAllowFrom: string;
	personality: string;
	language: string;
	timezone: string;
}

const createTediSchema = z.object({
	name: z.string().trim().min(1, "Enter a tedi name."),
	displayName: z.string(),
	model: z.string().min(1, "Choose a model."),
	channel: z.enum(["none", "telegram", "webchat"]),
	telegramBotToken: z.string(),
	telegramDmPolicy: z.enum(["pairing", "open", "disabled"]),
	telegramGroupPolicy: z.enum(["open", "allowlist", "disabled"]),
	telegramRequireMention: z.boolean(),
	telegramGroupAllowFrom: z.string(),
	personality: z.string(),
	language: z.string().min(1),
	timezone: z.string().min(1),
});

const INITIAL_STATE: LaunchState = {
	name: "",
	displayName: "",
	// Empty until the contract-backed catalog resolves an allowed default: the
	// launcher must never pre-select a ref it has not verified is selectable.
	model: "",
	channel: "telegram",
	telegramBotToken: "",
	telegramDmPolicy: "pairing",
	telegramGroupPolicy: "open",
	telegramRequireMention: true,
	telegramGroupAllowFrom: "",
	personality: "",
	language: "en",
	timezone: "Europe/Berlin",
};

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

const LANGUAGES = [
	{ value: "en", label: "English" },
	{ value: "de", label: "Deutsch" },
	{ value: "pl", label: "Polski" },
	{ value: "es", label: "Español" },
	{ value: "fr", label: "Français" },
];

const TIMEZONES = [
	"Europe/Berlin",
	"Europe/London",
	"Europe/Warsaw",
	"America/New_York",
	"America/Los_Angeles",
	"Asia/Tokyo",
	"UTC",
];

const TIMEZONE_OPTIONS = TIMEZONES.map((timezone) => ({
	value: timezone,
	label: timezone,
}));

async function setSecret(tediId: string, name: string, value: string) {
	await osApi.tediSecrets.set({ tediId, name, value });
}

export function buildRuntimeModelOverrides(model: string) {
	return {
		agents: {
			defaults: {
				model: {
					primary: model,
				},
			},
		},
	};
}

export function parseIdentifierList(value: string): string[] {
	return value
		.split(/[\n,]/)
		.map((item) => item.trim())
		.filter(Boolean);
}

function buildTelegramConfig(state: LaunchState) {
	return {
		dmPolicy: state.telegramDmPolicy,
		groupPolicy: state.telegramGroupPolicy,
		requireMention: state.telegramRequireMention,
		...(state.telegramGroupPolicy === "allowlist"
			? { groupAllowFrom: parseIdentifierList(state.telegramGroupAllowFrom) }
			: {}),
	};
}

function buildChannelMetadata(state: LaunchState, validation: ValidationState) {
	const channelInfo =
		state.channel === "telegram" ? validation.telegram : undefined;

	switch (state.channel) {
		case "telegram":
			return {
				telegram: {
					enabled: true,
					...(channelInfo?.valid
						? {
								botUsername: channelInfo.botUsername,
								botId: channelInfo.botId,
							}
						: {}),
				},
			};
		default:
			return undefined;
	}
}

/** Safe fields a duplicate starts from: no memory, secrets, mailbox or channels. */
export function tediDuplicateDefaults(source: TediType) {
	const runtime = source.runtimeOverrides as {
		agents?: { defaults?: { model?: { primary?: unknown } } };
	} | null;
	const primary = runtime?.agents?.defaults?.model?.primary;
	return {
		name: `${source.name} copy`,
		displayName: source.displayName ? `${source.displayName} copy` : "",
		personality: source.personality ?? "",
		language: source.language ?? INITIAL_STATE.language,
		timezone: source.timezone ?? INITIAL_STATE.timezone,
		model: typeof primary === "string" ? primary : "",
		toolPolicy: source.toolPolicy ?? undefined,
	};
}

export function modelDenialText(model: {
	deniedBy: { detail: string } | null;
}): string | null {
	return model.deniedBy?.detail ?? null;
}

export function CreateTediPage({
	channel,
	advanced,
	onChannelChange,
	onAdvancedChange,
	duplicateFrom,
}: {
	/** Source tedi id: prefill the form from it (see tediDuplicateDefaults). */
	duplicateFrom?: string;
	channel: CreateTediChannel;
	advanced: boolean;
	onChannelChange: (channel: CreateTediChannel) => void;
	onAdvancedChange: (advanced: boolean) => void;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const canCreateTedis = useCanCreateTedis();
	const form = useZodForm({
		schema: createTediSchema,
		defaultValues: { ...INITIAL_STATE, channel },
		onSubmit: () => handleLaunch(),
	});
	const state = useStore(form.store, (snapshot) => snapshot.values);
	const source = useQuery({
		...tediDetailQueryOptions(duplicateFrom ?? ""),
		enabled: Boolean(duplicateFrom),
	});
	const [copiedToolPolicy, setCopiedToolPolicy] = useState<
		TediType["toolPolicy"]
	>(undefined);
	const [prefilled, setPrefilled] = useState(false);
	useEffect(() => {
		if (!source.data || prefilled) return;
		const { toolPolicy, ...values } = tediDuplicateDefaults(source.data);
		for (const [key, value] of Object.entries(values)) {
			if (value) form.setFieldValue(key as keyof LaunchState, value as never);
		}
		setCopiedToolPolicy(toolPolicy);
		setPrefilled(true);
	}, [source.data, prefilled]);
	const [error, setError] = useState("");
	const [validationResults, setValidationResults] = useState<ValidationState>(
		{},
	);

	const parsedTelegramAllowlist = useMemo(
		() => parseIdentifierList(state.telegramGroupAllowFrom),
		[state.telegramGroupAllowFrom],
	);
	const invalidTelegramAllowlist = parsedTelegramAllowlist.filter(
		(value) => !/^\d+$/.test(value),
	);

	// Organization-scope catalog: no tedi exists yet, so the per-tedi filters are
	// deliberately absent from the chain rather than passing over an unread input.
	const modelCatalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
	});
	useEffect(() => {
		if (form.state.values.channel !== channel) {
			form.setFieldValue("channel", channel);
		}
	}, [channel]);
	const models = useMemo(
		() => modelsForNewSelection(modelCatalog.data?.models ?? []),
		[modelCatalog.data],
	);
	const modelOptions = useMemo(
		() =>
			models.map((model) => ({
				...model,
				value: model.ref,
				label: `${model.label}${model.allowed ? "" : " — unavailable"}`,
			})),
		[models],
	);
	const selectedModel = models.find((model) => model.ref === state.model);
	// Seed the picker from the projection's own effective routing answer, falling
	// back to the first ALLOWED model. Never a hardcoded ref.
	useEffect(() => {
		if (state.model || models.length === 0) return;
		const fallback = initialModelRef(
			models,
			modelCatalog.data?.routing.modelRef,
		);
		if (fallback) form.setFieldValue("model", fallback);
	}, [models, modelCatalog.data, state.model]);
	const secretCount = state.telegramBotToken.trim().length > 0 ? 1 : 0;

	const channelPresenceReady =
		state.channel === "telegram"
			? state.telegramBotToken.trim().length > 0 &&
				(state.telegramGroupPolicy !== "allowlist" ||
					parsedTelegramAllowlist.length > 0)
			: true;

	const channelValidationReady =
		state.channel === "telegram"
			? validationResults.telegram?.valid === true
			: true;

	const canLaunch =
		canCreateTedis &&
		state.name.trim().length > 0 &&
		channelPresenceReady &&
		channelValidationReady &&
		invalidTelegramAllowlist.length === 0;

	const validateTokenMutation = useMutation({
		mutationFn: async (params: { channel: TestableChannel; token: string }) => {
			return osApi.tedis.validateChannelToken({
				channel: params.channel,
				token: params.token,
			});
		},
		onSuccess: (data, variables) => {
			setValidationResults((prev) => ({ ...prev, [variables.channel]: data }));
		},
	});

	const createMutation = useMutation({
		...osQuery.tedis.create.mutationOptions(),
		onSuccess: async (data) => {
			const tediId = data.id;
			const postLaunchIssues: string[] = [];

			const secretWrites: Promise<void>[] = [];
			if (state.channel === "telegram" && state.telegramBotToken.trim()) {
				secretWrites.push(
					setSecret(
						tediId,
						"TELEGRAM_BOT_TOKEN",
						state.telegramBotToken.trim(),
					),
				);
			}
			const secretResults = await Promise.allSettled(secretWrites);
			const secretFailures = secretResults.filter(
				(result) => result.status === "rejected",
			);
			if (secretFailures.length > 0) {
				postLaunchIssues.push(
					`${secretFailures.length} secret${secretFailures.length === 1 ? "" : "s"} failed to save`,
				);
			}

			if (copiedToolPolicy) {
				try {
					await osApi.tedis.update({ tediId, toolPolicy: copiedToolPolicy });
				} catch {
					postLaunchIssues.push("tool policy did not copy");
				}
			}

			const channelMetadata = buildChannelMetadata(state, validationResults);
			if (channelMetadata) {
				try {
					await osApi.tedis.update({
						tediId,
						channels: channelMetadata,
					});
				} catch {
					postLaunchIssues.push("channel metadata did not save");
				}
			}

			if (state.channel === "telegram") {
				try {
					await osApi.tedis.updateChannelConfig({
						tediId,
						channel: "telegram",
						config: buildTelegramConfig(state),
					});
				} catch {
					postLaunchIssues.push("Telegram settings did not save");
				}
			}

			try {
				await osApi.tedis.syncConfig({ tediId });
			} catch {
				postLaunchIssues.push("config sync did not finish");
			}

			try {
				const wakeResult = await osApi.tedis.wake({ tediId });
				if (!wakeResult.ready && wakeResult.status !== "running") {
					postLaunchIssues.push("runtime is still warming up");
				}
			} catch {
				postLaunchIssues.push("runtime wake-up did not confirm readiness");
			}

			await Promise.all([
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
				queryClient.invalidateQueries({ queryKey: osQueryKeys.tediSecrets() }),
			]);

			if (postLaunchIssues.length > 0) {
				toast.warning(`Tedi launched, but ${postLaunchIssues.join("; ")}.`);
			}

			if (postLaunchIssues.length === 0) {
				if (state.channel === "telegram") {
					toast.success(
						validationResults.telegram?.botUsername
							? `Tedi launched and Telegram is ready via @${validationResults.telegram.botUsername}.`
							: "Tedi launched and Telegram is ready.",
					);
				} else {
					toast.success("Tedi launched");
				}
			}

			navigate({
				to: "/team/$tediId",
				params: { tediId },
			});
		},
		onError: (mutationError) => {
			setError(mutationError.message || "Failed to launch tedi");
		},
	});

	const runValidation = (channel: TestableChannel, token: string) => {
		if (!token.trim()) return;
		validateTokenMutation.mutate({ channel, token: token.trim() });
	};

	const selectedValidation =
		state.channel === "telegram" ? validationResults.telegram : undefined;

	const handleLaunch = () => {
		setError("");
		createMutation.mutate({
			name: state.name.trim(),
			displayName: state.displayName.trim() || undefined,
			personality: state.personality.trim() || undefined,
			language: state.language,
			timezone: state.timezone,
			runtimeOverrides: state.model
				? buildRuntimeModelOverrides(state.model)
				: undefined,
		});
	};

	function ChannelTestButton({
		channel,
		token,
	}: {
		channel: TestableChannel;
		token: string;
	}) {
		const result = validationResults[channel];
		const isLoading =
			validateTokenMutation.isPending &&
			validateTokenMutation.variables?.channel === channel;

		return (
			<div className="mt-2 flex flex-wrap items-center gap-2">
				<Button
					type="button"
					variant="outline"
					disabled={!token.trim() || isLoading}
					onClick={() => runValidation(channel, token)}
				>
					{isLoading ? (
						<>
							<Loader aria-label="Testing" className="mr-1" size={12} />
							Testing…
						</>
					) : (
						"Test Connection"
					)}
				</Button>
				{result ? (
					<Text
						as="span"
						role="label"
						className={`flex items-center gap-1 ${result.valid ? "text-kumo-success" : "text-kumo-danger"}`}
					>
						{result.valid ? (
							<>
								<CheckCircle className="h-3.5 w-3.5" />
								Connected as{" "}
								{result.botUsername ? `@${result.botUsername}` : "verified bot"}
							</>
						) : (
							<>
								<XCircle className="h-3.5 w-3.5" />
								{result.error}
							</>
						)}
					</Text>
				) : null}
			</div>
		);
	}

	return (
		<Page width="md">
			<PageHeader>
				<PageHeading>
					<Link
						to="/team"
						search={{ tab: "tedis", page: 1 }}
						className="text-kumo-subtle type-tedix-body hover:text-kumo-default"
					>
						← Back to Tedis
					</Link>
					<PageTitle className="mt-3">Add a tedi</PageTitle>
					<PageDescription>
						Choose a name and instructions for your new assistant.
					</PageDescription>
				</PageHeading>
				<PageActions>
					<Badge variant="secondary">New tedi</Badge>
				</PageActions>
			</PageHeader>

			<form
				onSubmit={(event) => {
					event.preventDefault();
					event.stopPropagation();
					if (canLaunch && !createMutation.isPending) void form.handleSubmit();
				}}
				className="min-w-0"
			>
				<Card>
					<CardHeader>
						<CardTitle>Tedi settings</CardTitle>
					</CardHeader>
					<CardContent className="space-y-4">
						<FormField
							form={form}
							name="name"
							label="Tedi name"
							description="Choose a name your team will recognize."
						>
							{(field, meta) => (
								<FormInput
									field={field}
									{...meta}
									required
									placeholder="Support tedi"
								/>
							)}
						</FormField>

						<FormField
							form={form}
							name="displayName"
							label="Display name"
							optional
							description="Optional friendly name shown throughout Tedix."
						>
							{(field, meta) => (
								<FormInput
									field={field}
									{...meta}
									placeholder="Optional friendly name"
								/>
							)}
						</FormField>

						<div className="grid gap-4 md:grid-cols-2">
							<div className="min-w-0 space-y-2">
								<FormField
									form={form}
									name="model"
									label="Model"
									description="Choose an allowed model from the organization catalog."
								>
									{(field, meta) => (
										<FormSelect
											field={field}
											{...meta}
											disabled={models.length === 0}
											items={modelOptions}
										>
											{modelOptions.map((model) => (
												<SelectItem
													key={model.ref}
													value={model.ref}
													disabled={!model.allowed}
												>
													{model.label}
												</SelectItem>
											))}
										</FormSelect>
									)}
								</FormField>
								{modelCatalog.isPending ? (
									<Text role="label" tone="secondary">
										Loading the model catalog…
									</Text>
								) : modelCatalog.error ? (
									<Text role="label" className="text-kumo-danger">
										The model catalog could not be read, so no model can be
										selected.
									</Text>
								) : selectedModel && !selectedModel.allowed ? (
									<Text role="label" className="text-kumo-danger">
										{modelDenialText(selectedModel)}
									</Text>
								) : null}
							</div>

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
						</div>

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
													setValidationResults((prev) => ({
														...prev,
														telegram: undefined,
													}));
												}}
												placeholder="123456:ABC-DEF..."
												className="font-mono"
											/>
										)}
									</FormField>
									<ChannelTestButton
										channel="telegram"
										token={state.telegramBotToken}
									/>
								</div>

								<div className="grid gap-4 md:grid-cols-2">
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
										<Label
											htmlFor="telegram-require-mention"
											className="font-medium"
										>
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
											For the bot to see full group traffic, disable privacy
											mode in @BotFather or make the bot a group admin, then
											re-add it to the group.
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
								No extra secrets needed — the tedi launches with built-in
								webchat only.
							</Text>
						) : null}

						{state.channel === "none" ? (
							<Text role="body" tone="secondary">
								Launch now with no channel token. You can connect Telegram or
								pair devices later.
							</Text>
						) : null}

						<Collapsible open={advanced} onOpenChange={onAdvancedChange}>
							<CollapsibleDefaultTrigger className="flex min-h-9 w-full items-center gap-2 rounded-lg border border-kumo-line px-3 py-2 text-left hover:bg-kumo-tint coarse:min-h-11">
								<Text as="span" role="body" weight="medium">
									Advanced options
								</Text>
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent className="pt-4">
								<div className="space-y-4">
									<FormField
										form={form}
										name="personality"
										label="Personality"
										optional
										description="Optional working style and tone; what it may do is set separately."
									>
										{(field, meta) => (
											<FormTextarea
												field={field}
												{...meta}
												placeholder="Optional SOUL.md-style personality prompt"
												rows={5}
											/>
										)}
									</FormField>
									<div className="grid gap-4 md:grid-cols-2">
										<FormField
											form={form}
											name="language"
											label="Language"
											description="Preferred response language."
										>
											{(field, meta) => (
												<FormSelect field={field} {...meta} items={LANGUAGES}>
													{LANGUAGES.map((language) => (
														<SelectItem
															key={language.value}
															value={language.value}
														>
															{language.label}
														</SelectItem>
													))}
												</FormSelect>
											)}
										</FormField>
										<FormField
											form={form}
											name="timezone"
											label="Timezone"
											description="Local-time context for schedules and coordination."
										>
											{(field, meta) => (
												<FormSelect
													field={field}
													{...meta}
													items={TIMEZONE_OPTIONS}
												>
													{TIMEZONE_OPTIONS.map((timezone) => (
														<SelectItem
															key={timezone.value}
															value={timezone.value}
														>
															{timezone.label}
														</SelectItem>
													))}
												</FormSelect>
											)}
										</FormField>
									</div>
								</div>
							</CollapsibleDefaultContent>
						</Collapsible>

						<section
							aria-labelledby="launch-readiness-title"
							className="grid gap-4 border-kumo-line border-t pt-5 sm:grid-cols-2"
						>
							<div className="sm:col-span-2">
								<Text
									as="h2"
									id="launch-readiness-title"
									role="section"
									weight="semibold"
								>
									Ready to add your tedi?
								</Text>
								<Text role="body" tone="secondary" className="mt-1">
									Confirm the model, connection, and authority checks before
									creating this durable worker.
								</Text>
							</div>
							<div className="grid gap-3">
								<div>
									<Text role="label" tone="secondary">
										Model
									</Text>
									<Text weight="medium">
										{selectedModel?.label ?? (state.model || "Not selected")}
									</Text>
								</div>
								<div>
									<Text role="label" tone="secondary">
										Connection
									</Text>
									<Text weight="medium" className="capitalize">
										{state.channel === "none" ? "Connect later" : state.channel}
									</Text>
									{state.channel === "telegram" ? (
										<Text role="label" tone="secondary" className="mt-1">
											DMs: {state.telegramDmPolicy} · Groups:{" "}
											{state.telegramGroupPolicy} · Mention-only:{" "}
											{state.telegramRequireMention ? "on" : "off"}
										</Text>
									) : null}
								</div>
							</div>
							<div className="grid gap-3">
								<div>
									<Text role="label" tone="secondary">
										Readiness
									</Text>
									<div className="mt-1 space-y-1 text-kumo-subtle type-tedix-label">
										<p>Name: {state.name.trim() ? "ready" : "missing"}</p>
										<p>
											Channel inputs:{" "}
											{channelPresenceReady ? "ready" : "needs attention"}
										</p>
										<p>
											Token test:{" "}
											{state.channel === "none" || state.channel === "webchat"
												? "not required"
												: selectedValidation?.valid
													? "verified"
													: "not verified"}
										</p>
									</div>
								</div>
								<div>
									<Text role="label" tone="secondary">
										Secrets to store
									</Text>
									<Text weight="medium">{secretCount}</Text>
								</div>
							</div>
						</section>

						{error ? (
							<Text role="body" tone="error" as="p">
								{error}
							</Text>
						) : null}

						{!canCreateTedis ? (
							<p className="text-kumo-subtle text-sm" role="note">
								{TEDIS_CREATE_DENIED_REASON}
							</p>
						) : null}

						<Button
							type="submit"
							disabled={!canLaunch || createMutation.isPending}
							className="w-full"
							title={!canCreateTedis ? TEDIS_CREATE_DENIED_REASON : undefined}
						>
							<RocketLaunch className="mr-2 h-4 w-4" />
							{createMutation.isPending ? "Adding…" : "Add a tedi"}
						</Button>
					</CardContent>
				</Card>
			</form>
		</Page>
	);
}
