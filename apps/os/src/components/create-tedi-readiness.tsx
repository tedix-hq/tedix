import { CheckCircle, XCircle } from "@phosphor-icons/react";
import {
	type LaunchState,
	TELEGRAM_DM_POLICY_OPTIONS,
	TELEGRAM_GROUP_POLICY_OPTIONS,
	type TestableChannel,
	type ValidationResult,
} from "@/components/create-tedi-form";
import { Button } from "@/components/kumo/button";
import { Loader } from "@/components/kumo/loader";
import { PageSection, SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";

export function ChannelTestButton({
	channel,
	token,
	result,
	isLoading,
	onTest,
}: {
	channel: TestableChannel;
	token: string;
	result: ValidationResult | undefined;
	isLoading: boolean;
	onTest: (channel: TestableChannel, token: string) => void;
}) {
	return (
		<div className="mt-2 flex flex-wrap items-center gap-2">
			<Button
				type="button"
				variant="outline"
				disabled={!token.trim() || isLoading}
				onClick={() => onTest(channel, token)}
			>
				{isLoading ? (
					<>
						<Loader aria-label="Testing" className="mr-1" size={12} />
						Testing…
					</>
				) : (
					"Test connection"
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
							{result.botUsername ? `@${result.botUsername}` : "your bot"}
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

export function CreateTediReadiness({
	state,
	selectedModelLabel,
	channelPresenceReady,
	validation,
	secretCount,
}: {
	state: LaunchState;
	selectedModelLabel: string | undefined;
	channelPresenceReady: boolean;
	validation: ValidationResult | undefined;
	secretCount: number;
}) {
	return (
		<PageSection
			aria-labelledby="launch-readiness-title"
			className="grid gap-4 border-kumo-hairline border-t pt-6 sm:grid-cols-2"
		>
			<div className="sm:col-span-2">
				<SectionTitle id="launch-readiness-title">
					Ready to add your tedi?
				</SectionTitle>
				<Text role="body" tone="secondary" className="mt-1">
					Check the model and the connection before you add this tedi.
				</Text>
			</div>
			<div className="grid gap-3">
				<div>
					<Text role="label" tone="secondary">
						Model
					</Text>
					<Text weight="medium">
						{selectedModelLabel ?? (state.model || "Not selected")}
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
							Direct messages:{" "}
							{
								TELEGRAM_DM_POLICY_OPTIONS.find(
									({ value }) => value === state.telegramDmPolicy,
								)?.label
							}
							. Groups:{" "}
							{
								TELEGRAM_GROUP_POLICY_OPTIONS.find(
									({ value }) => value === state.telegramGroupPolicy,
								)?.label
							}
							{state.telegramGroupPolicy === "disabled"
								? "."
								: state.telegramRequireMention
									? ", only when mentioned."
									: ", every message."}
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
							Connection details:{" "}
							{channelPresenceReady ? "ready" : "something is missing"}
						</p>
						<p>
							Connection test:{" "}
							{state.channel === "none" || state.channel === "webchat"
								? "not needed"
								: validation?.valid
									? "passed"
									: "not done yet"}
						</p>
					</div>
				</div>
				<div>
					<Text role="label" tone="secondary">
						Tokens Tedix will store
					</Text>
					<Text weight="medium">{secretCount}</Text>
				</div>
			</div>
		</PageSection>
	);
}
