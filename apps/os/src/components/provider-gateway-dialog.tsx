import { gatewayBaseUrlSchema } from "@tedix/api-contract/schemas/runner-providers";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import {
	accountIdError,
	accountIdFromPaste,
	gatewayIdError,
} from "@/lib/cloudflare-ids";
import { errorMessage } from "@/lib/orpc-error";
import {
	parseGatewayHeaderLines,
	type RunnerProviderGateway,
} from "@/lib/runner-policy-provider-edits";

type GatewayType = RunnerProviderGateway["type"];

/** Gateway settings without the secret name, which Tedix picks per gateway. */
export type GatewaySettings =
	| { type: "cloudflare-ai-gateway"; accountId: string; gatewayId: string }
	| { type: "openai-compatible"; baseUrl: string };

/** What the gateway answered when Tedix listed its models and called one. */
export type GatewayTest = {
	models: string[];
	modelsError?: string;
	call: { ok: boolean; model: string | null; error?: string };
};

const TYPE_LABELS: Record<GatewayType, string> = {
	"openai-compatible": "OpenAI-compatible URL (OpenRouter, LiteLLM, Portkey)",
	"cloudflare-ai-gateway": "Cloudflare AI Gateway",
};

const MODELS_SHOWN = 30;

/**
 * Settings > Providers > Add provider > Your gateway. Saving stores the key
 * as an encrypted organization secret, lists the gateway's models, sends one
 * short test call and saves the gateway; chat then offers the models the
 * admin picks. Calls go straight to the gateway, so its own logs show them.
 */
export function ProviderGatewayDialog({
	open,
	onOpenChange,
	replacing,
	onSave,
	onModels,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** The gateway whose key is being replaced; its settings stay. */
	replacing?: {
		name: string;
		settings: GatewaySettings;
		/** Names of the extra headers already saved; values are never shown. */
		headerNames?: string[];
	};
	onSave: (input: {
		name: string;
		settings: GatewaySettings;
		secret: string;
		/** Extra request headers to store as organization secrets. */
		headers: Array<{ name: string; value: string }>;
		model?: string;
	}) => Promise<{ id: string; test: GatewayTest }>;
	onModels: (id: string, models: string[]) => Promise<void>;
}) {
	const [type, setType] = useState<GatewayType>(
		replacing?.settings.type ?? "openai-compatible",
	);
	const [values, setValues] = useState<Record<string, string>>({});
	const [headerText, setHeaderText] = useState("");
	const [busy, setBusy] = useState(false);
	const [saved, setSaved] = useState<{ id: string; test: GatewayTest } | null>(
		null,
	);
	const [picked, setPicked] = useState<Set<string>>(new Set());
	const [filter, setFilter] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [modelsSaved, setModelsSaved] = useState(false);
	const activeType = replacing?.settings.type ?? type;
	const initial = (key: string) => {
		const settings = replacing?.settings as Record<string, string> | undefined;
		return key === "name" ? (replacing?.name ?? "") : (settings?.[key] ?? "");
	};
	const value = (key: string) => (values[key] ?? initial(key)).trim();
	const fields: Array<{
		key: string;
		label: string;
		placeholder?: string;
		secret?: boolean;
		optional?: boolean;
		check?: (value: string) => string | null;
		fromPaste?: (text: string) => string;
	}> = [
		...(replacing
			? []
			: [{ key: "name", label: "Name", placeholder: "e.g. OpenRouter" }]),
		...(activeType === "cloudflare-ai-gateway"
			? [
					{
						key: "accountId",
						label: "Account ID",
						check: accountIdError,
						fromPaste: accountIdFromPaste,
					},
					{ key: "gatewayId", label: "Gateway ID", check: gatewayIdError },
					{ key: "secret", label: "API token", secret: true },
					{
						key: "model",
						label: "Model to test",
						placeholder: "openai/gpt-5-mini",
					},
				]
			: [
					{
						key: "baseUrl",
						label: "Address",
						placeholder: "https://openrouter.ai/api/v1",
					},
					{ key: "secret", label: "API key", secret: true },
					{
						key: "model",
						label: "Model to test",
						placeholder: "The first model the gateway lists",
						optional: true,
					},
				]),
	];
	const fieldError = (field: (typeof fields)[number]) => {
		const entered = value(field.key);
		return entered ? (field.check?.(entered) ?? null) : null;
	};
	const complete = fields.every(
		(field) => field.optional || (value(field.key) && !fieldError(field)),
	);
	const close = (next: boolean) => {
		if (!next) {
			setValues({});
			setHeaderText("");
			setSaved(null);
			setPicked(new Set());
			setFilter("");
			setError(null);
			setModelsSaved(false);
		}
		onOpenChange(next);
	};
	const listed =
		saved && (saved.test.call.ok || !replacing)
			? [
					...new Set([
						...(saved.test.call.model ? [saved.test.call.model] : []),
						...saved.test.models,
					]),
				]
			: [];
	const needle = filter.trim().toLowerCase();
	const matching = needle
		? listed.filter((model) => model.toLowerCase().includes(needle))
		: listed;
	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						{replacing ? `Replace ${replacing.name} key` : "Your gateway"}
					</DialogTitle>
					<DialogDescription>
						Chat calls go straight to your gateway with your key, so they show
						in its own logs and it bills you; Tedix adds no fee. Tedix stores
						the key encrypted and shows only its last four characters. Saving
						lists the gateway's models and sends one short test call.
					</DialogDescription>
				</DialogHeader>
				{!saved ? (
					<form
						className="grid gap-4"
						onSubmit={async (event) => {
							event.preventDefault();
							setError(null);
							const parsed = parseGatewayHeaderLines(headerText);
							if (parsed.error) {
								setError(parsed.error);
								return;
							}
							if (activeType === "openai-compatible") {
								const address = gatewayBaseUrlSchema.safeParse(
									value("baseUrl"),
								);
								if (!address.success) {
									setError(
										address.error.issues[0]?.message ?? "Check the address",
									);
									return;
								}
							}
							setBusy(true);
							const settings: GatewaySettings =
								activeType === "cloudflare-ai-gateway"
									? {
											type: activeType,
											accountId: value("accountId"),
											gatewayId: value("gatewayId"),
										}
									: { type: activeType, baseUrl: value("baseUrl") };
							try {
								const result = await onSave({
									name: replacing?.name ?? value("name"),
									settings,
									secret: value("secret"),
									headers: parsed.headers,
									...(value("model") ? { model: value("model") } : {}),
								});
								setSaved(result);
								setPicked(
									new Set(
										result.test.call.ok && result.test.call.model
											? [result.test.call.model]
											: [],
									),
								);
							} catch (failure) {
								setError(
									errorMessage(
										failure,
										"Tedix could not test this gateway. Check the details and try again.",
									),
								);
							} finally {
								setBusy(false);
							}
						}}
					>
						{!replacing && (
							<label className="grid gap-1.5">
								<Text role="label" weight="medium">
									Gateway type
								</Text>
								<Select
									value={type}
									onValueChange={(next) => {
										setType(next as GatewayType);
										setValues({ name: values.name ?? "" });
									}}
								>
									<SelectTrigger aria-label="Gateway type" size="sm">
										<SelectValue>
											{(next) =>
												TYPE_LABELS[next as GatewayType] ?? String(next)
											}
										</SelectValue>
									</SelectTrigger>
									<SelectContent>
										{(Object.keys(TYPE_LABELS) as GatewayType[]).map((id) => (
											<SelectItem key={id} value={id}>
												{TYPE_LABELS[id]}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</label>
						)}
						{fields.map((field) => {
							const invalid = fieldError(field);
							return (
								<label key={field.key} className="grid gap-1.5">
									<Text role="label" weight="medium">
										{field.label}
									</Text>
									<Input
										size="sm"
										type={field.secret ? "password" : "text"}
										autoComplete="off"
										spellCheck={false}
										aria-label={field.label}
										aria-invalid={invalid ? true : undefined}
										placeholder={field.placeholder}
										value={values[field.key] ?? initial(field.key)}
										onChange={(event) =>
											setValues({
												...values,
												[field.key]: field.fromPaste
													? field.fromPaste(event.target.value)
													: event.target.value,
											})
										}
									/>
									{invalid && (
										<Text role="caption" tone="error" aria-live="polite">
											{invalid}
										</Text>
									)}
								</label>
							);
						})}
						<label className="grid gap-1.5">
							<Text role="label" weight="medium">
								Extra headers (optional)
							</Text>
							<Textarea
								aria-label="Extra headers"
								autoComplete="off"
								spellCheck={false}
								rows={3}
								placeholder={
									"HTTP-Referer: https://example.com\nX-Title: My app"
								}
								value={headerText}
								onChange={(event) => setHeaderText(event.target.value)}
							/>
							<Text role="caption" tone="secondary">
								One per line, as Name: value. Values are stored encrypted like
								the key and only the names are shown
								{replacing?.headerNames?.length
									? `; saved now: ${replacing.headerNames.join(", ")}. Entering headers replaces that list`
									: ""}
								.
							</Text>
						</label>
						{activeType === "cloudflare-ai-gateway" && (
							<Text role="caption" tone="secondary">
								Use a Cloudflare API token that may run AI Gateway. Models are
								named provider/model, such as openai/gpt-5-mini or
								workers-ai/@cf/meta/llama-3.1-8b-instruct; the gateway's stored
								keys or unified billing pay for them.
							</Text>
						)}
						{error && (
							<Alert variant="destructive">
								<AlertTitle>Not saved</AlertTitle>
								<AlertDescription>{error}</AlertDescription>
							</Alert>
						)}
						<DialogFooter>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => close(false)}
							>
								Cancel
							</Button>
							<Button
								type="submit"
								size="sm"
								disabled={busy || !complete}
								loading={busy}
							>
								Save and test
							</Button>
						</DialogFooter>
					</form>
				) : (
					<div className="grid gap-4">
						<Alert variant={saved.test.call.ok ? "default" : "destructive"}>
							<AlertTitle>
								{saved.test.call.ok
									? "Test call passed"
									: replacing
										? "Test call failed; your current key is unchanged"
										: "Test call failed"}
							</AlertTitle>
							<AlertDescription>
								{saved.test.call.ok
									? `${saved.test.call.model ?? "The model"} answered. ${
											replacing
												? "The replacement key is saved. The gateway's on/off setting is unchanged."
												: "The gateway is saved and on."
										}`
									: replacing
										? (saved.test.call.error ?? "The gateway refused the call.")
										: `${saved.test.call.error ?? "The gateway refused the call."} The gateway is saved but off until a test passes.`}
							</AlertDescription>
						</Alert>
						{(saved.test.call.ok || !replacing) && (
							<Text role="caption" tone="secondary">
								{saved.test.models.length
									? `The gateway lists ${saved.test.models.length} models. Pick the ones chat offers; you can add more by id later.`
									: `${saved.test.modelsError ?? "The gateway lists no models."} Add model ids on the provider card.`}
							</Text>
						)}
						{listed.length > MODELS_SHOWN && (
							<Input
								size="sm"
								aria-label="Search the gateway's models"
								placeholder={`Search ${listed.length} models`}
								value={filter}
								onChange={(event) => setFilter(event.target.value)}
							/>
						)}
						<div className="grid max-h-64 gap-1.5 overflow-y-auto">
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
						{error && (
							<Alert variant="destructive">
								<AlertTitle>Not saved</AlertTitle>
								<AlertDescription>{error}</AlertDescription>
							</Alert>
						)}
						<DialogFooter>
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={() => close(false)}
							>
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
											await onModels(saved.id, [...picked]);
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
									{modelsSaved
										? "Models saved"
										: `Offer ${picked.size} in chat`}
								</Button>
							)}
						</DialogFooter>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
