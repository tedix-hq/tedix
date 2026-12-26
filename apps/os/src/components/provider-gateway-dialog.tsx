import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { gatewayBaseUrlSchema } from "@tedix/api-contract/schemas/runner-providers";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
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
import { parseGatewayHeaderLines } from "@/lib/runner-policy-provider-edits";
import { ProviderGatewayTestResult } from "./provider-gateway-test-result";
import type { GatewaySettings, GatewayTest } from "./provider-gateway-types";

type GatewayType = GatewaySettings["type"];

const TYPE_LABELS: Record<GatewayType, string> = {
	"openai-compatible": "OpenAI-compatible URL (OpenRouter, LiteLLM, Portkey)",
	"cloudflare-ai-gateway": "Cloudflare AI Gateway",
};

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
	const [error, setError] = useState<string | null>(null);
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
						placeholder: "openai/gpt-6-mini",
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
			setError(null);
		}
		onOpenChange(next);
	};
	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent size="sm" showCloseButton>
				<DialogHeader>
					<DialogTitle>
						{replacing ? `Replace ${replacing.name} key` : "Your gateway"}
					</DialogTitle>
					<DialogDescription>
						{saved
							? "Choose which models people can use in chat."
							: "Your gateway bills you directly. Tedix encrypts your key and sends one short test request when you save."}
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
								const { call, models } = result.test;
								if (call.ok) setSaved(result);
								else
									setError(
										[
											call.error ?? "The gateway refused the call.",
											replacing ? "Your current key is unchanged." : null,
											result.test.status !== "auth_failed" && models.length
												? `The gateway lists ${models.slice(0, 3).join(", ")}${models.length > 3 ? ` and ${models.length - 3} more` : ""}.`
												: null,
											"Correct the details and try again.",
										]
											.filter(Boolean)
											.join(" "),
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
						<Collapsible defaultOpen={Boolean(replacing?.headerNames?.length)}>
							<CollapsibleDefaultTrigger>
								Extra headers (optional)
							</CollapsibleDefaultTrigger>
							<CollapsibleDefaultContent keepMounted>
								<div className="grid gap-2">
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
										Enter one header per line. Tedix encrypts the values.
										{replacing?.headerNames?.length
											? ` New headers replace ${replacing.headerNames.join(", ")}.`
											: ""}
									</Text>
								</div>
							</CollapsibleDefaultContent>
						</Collapsible>
						{activeType === "cloudflare-ai-gateway" && (
							<Text role="caption" tone="secondary">
								Use a Cloudflare API token that may run AI Gateway. Models are
								named provider/model, such as openai/gpt-6-mini or
								workers-ai/@cf/meta/llama-3.1-8b-instruct; the gateway's stored
								keys or unified billing pay for them.
							</Text>
						)}
						{error && (
							<Alert
								ref={(outcome: HTMLElement | null) =>
									outcome?.scrollIntoView({ block: "center" })
								}
								variant="destructive"
							>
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
					<ProviderGatewayTestResult
						test={saved.test}
						replacing={Boolean(replacing)}
						onDone={() => close(false)}
						onModels={(models) => onModels(saved.id, models)}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}
