import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { DialogFooter } from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";
import type { GatewayTest } from "./provider-gateway-types";

const MODELS_SHOWN = 30;

/** Shown once the test call passed and the gateway is saved. */
export function ProviderGatewayTestResult({
	test,
	replacing,
	onDone,
	onModels,
}: {
	test: GatewayTest;
	replacing: boolean;
	onDone: () => void;
	onModels: (models: string[]) => Promise<void>;
}) {
	const { call, models, modelsError } = test;
	const [picked, setPicked] = useState(
		() => new Set(call.model ? [call.model] : []),
	);
	const [filter, setFilter] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [modelsSaved, setModelsSaved] = useState(false);
	const listed = [...new Set([...(call.model ? [call.model] : []), ...models])];
	const needle = filter.trim().toLowerCase();
	const matching = needle
		? listed.filter((model) => model.toLowerCase().includes(needle))
		: listed;

	return (
		<div className="grid gap-4">
			<Alert>
				<AlertTitle>The key works and is saved</AlertTitle>
				<AlertDescription>
					{`${call.model ?? "The model"} answered. ${
						replacing
							? "The gateway's on/off setting is unchanged."
							: "The gateway is on."
					}`}
				</AlertDescription>
			</Alert>
			<Text role="caption" tone="secondary">
				{models.length
					? `${picked.size} selected · ${listed.length} available`
					: call.model
						? "The gateway doesn’t list models. You can use the tested model below and add more by ID later."
						: (modelsError ?? "Add model IDs in the Models tab.")}
			</Text>
			{listed.length > MODELS_SHOWN && (
				<Input
					size="sm"
					aria-label="Search the gateway's models"
					placeholder={`Search ${listed.length} models`}
					value={filter}
					onChange={(event) => setFilter(event.target.value)}
				/>
			)}
			{listed.length > 0 && (
				<div className="grid max-h-64 gap-3 overflow-y-auto rounded-lg border border-kumo-hairline p-3">
					{!matching.length && (
						<Text role="caption" tone="secondary">
							No models match your search.
						</Text>
					)}
					{matching.slice(0, MODELS_SHOWN).map((model) => (
						<Checkbox
							key={model}
							label={model}
							checked={picked.has(model)}
							onCheckedChange={(checked) => {
								const next = new Set(picked);
								if (checked) next.add(model);
								else next.delete(model);
								setPicked(next);
								setModelsSaved(false);
							}}
						/>
					))}
				</div>
			)}
			{modelsSaved && (
				<Text role="caption" tone="secondary" aria-live="polite">
					To use one, open a chat and pick it in Chat settings &gt; Model. New
					chats start on the default model until you do.
				</Text>
			)}
			{error && (
				<Alert variant="destructive">
					<AlertTitle>Not saved</AlertTitle>
					<AlertDescription>{error}</AlertDescription>
				</Alert>
			)}
			<DialogFooter>
				<Button type="button" size="sm" variant="ghost" onClick={onDone}>
					Done
				</Button>
				{listed.length > 0 && (
					<Button
						size="sm"
						disabled={busy || picked.size === 0 || modelsSaved}
						loading={busy}
						onClick={async () => {
							setBusy(true);
							setError(null);
							try {
								await onModels([...picked]);
								setModelsSaved(true);
							} catch (failure) {
								setError(
									errorMessage(
										failure,
										"Tedix could not save the models for chat. Try again.",
									),
								);
							} finally {
								setBusy(false);
							}
						}}
					>
						{modelsSaved ? "Models saved" : `Offer ${picked.size} in chat`}
					</Button>
				)}
			</DialogFooter>
		</div>
	);
}
