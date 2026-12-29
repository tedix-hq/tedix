/** Launch Tedi — Tedix OS fast-path creation flow for new tedis. */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useStore } from "@tanstack/react-form";
import { Link, useNavigate } from "@tanstack/react-router";
import { RocketLaunch } from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import { Alert, AlertTitle } from "@/components/kumo/alert";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { toast } from "@/components/kumo/toast";
import { Text } from "@/components/kumo/text";
import { Button } from "@/components/kumo/button";
import { PageBack, PageSection, SectionTitle } from "@/components/kumo/page";
import { PageShell } from "@/components/kumo/page-shell";
import {
	CreateTediAdvancedOptions,
	CreateTediNameFields,
} from "@/components/create-tedi-basics";
import {
	CreateTediChannelFields,
	CreateTediChannelSelect,
	CreateTediReadiness,
} from "@/components/create-tedi-channels";
import {
	buildChannelMetadata,
	buildRuntimeModelOverrides,
	buildTelegramConfig,
	createTediSchema,
	INITIAL_STATE,
	parseIdentifierList,
	setSecret,
	tediDuplicateDefaults,
	type CreateTediChannel,
	type LaunchState,
	type TestableChannel,
	type ValidationState,
} from "@/components/create-tedi-form";
import {
	CreateTediModelField,
	useCreateTediModels,
} from "@/components/create-tedi-model";
import { TediLimitNotice, useTediLimit } from "@/components/tedi-limit-notice";
import { osApi } from "@/lib/api";
import { tediDetailQueryOptions } from "@/lib/query-options/tedis";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import {
	TEDIS_CREATE_DENIED_REASON,
	useCanCreateTedis,
} from "@/lib/tedi-permissions";

/** What a duplicate starts from; the tool policy is copied on its own. */
const DUPLICATED_FIELDS = [
	"name",
	"displayName",
	"personality",
	"language",
	"timezone",
	"model",
] as const;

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
	const { pending, limit } = useTediLimit(canCreateTedis);
	const showForm = !pending && !limit;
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
	const [copiedToolPolicy, setCopiedToolPolicy] =
		useState<TediType["toolPolicy"]>(undefined);
	const [prefilled, setPrefilled] = useState(false);
	useEffect(() => {
		if (!source.data || prefilled) return;
		const { toolPolicy, ...values } = tediDuplicateDefaults(source.data);
		for (const key of DUPLICATED_FIELDS) {
			if (values[key]) form.setFieldValue(key, values[key]);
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

	useEffect(() => {
		if (form.state.values.channel !== channel) {
			form.setFieldValue("channel", channel);
		}
	}, [channel]);
	const models = useCreateTediModels(form, state.model);
	const { selectedModel } = models;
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
		showForm &&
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

	return (
		<PageShell
			width="md"
			title="Add a tedi"
			description={
				showForm
					? "Choose a name and instructions for your new assistant."
					: undefined
			}
			above={
				<PageBack
					render={<Link to="/team" search={{ tab: "tedis", page: 1 }} />}
				>
					Back to Tedis
				</PageBack>
			}
			actions={
				showForm && (
					<Button
						type="submit"
						form="create-tedi-form"
						disabled={!canLaunch || createMutation.isPending}
						title={!canCreateTedis ? TEDIS_CREATE_DENIED_REASON : undefined}
					>
						<RocketLaunch aria-hidden size={14} />
						{createMutation.isPending ? "Adding…" : "Add a tedi"}
					</Button>
				)
			}
		>
			{limit && <TediLimitNotice {...limit} />}
			{pending && <Text aria-live="polite">Checking your plan…</Text>}
			{showForm && (
				<form
					id="create-tedi-form"
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						if (canLaunch && !createMutation.isPending)
							void form.handleSubmit();
					}}
					className="grid min-w-0 gap-6"
				>
					{error ? (
						<Alert variant="destructive">
							<AlertTitle>{error}</AlertTitle>
						</Alert>
					) : null}
					{!canCreateTedis ? (
						<Text role="body" tone="secondary">
							{TEDIS_CREATE_DENIED_REASON}
						</Text>
					) : null}
					<PageSection aria-labelledby="tedi-settings-title" className="gap-4">
						<SectionTitle id="tedi-settings-title">Tedi settings</SectionTitle>
						<CreateTediNameFields form={form} />

						<div className="grid items-start gap-4 md:grid-cols-2">
							<CreateTediModelField form={form} {...models} />
							<CreateTediChannelSelect
								form={form}
								onChannelChange={onChannelChange}
							/>
						</div>

						<CreateTediChannelFields
							form={form}
							state={state}
							validation={validationResults.telegram}
							isTesting={
								validateTokenMutation.isPending &&
								validateTokenMutation.variables?.channel === "telegram"
							}
							parsedTelegramAllowlist={parsedTelegramAllowlist}
							invalidTelegramAllowlist={invalidTelegramAllowlist}
							onTest={runValidation}
							onTokenChange={() =>
								setValidationResults((prev) => ({
									...prev,
									telegram: undefined,
								}))
							}
						/>

						<CreateTediAdvancedOptions
							form={form}
							advanced={advanced}
							onAdvancedChange={onAdvancedChange}
						/>
					</PageSection>

					<CreateTediReadiness
						state={state}
						selectedModelLabel={selectedModel?.label}
						channelPresenceReady={channelPresenceReady}
						validation={selectedValidation}
						secretCount={secretCount}
					/>
				</form>
			)}
		</PageShell>
	);
}
