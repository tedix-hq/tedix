import { useState } from "react";
import { Alert, AlertDescription } from "@/components/kumo/alert";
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
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { formatCount } from "@/lib/format";
import {
	type OpenCodeGatewayImport,
	parseOpenCodeGateways,
} from "@/lib/opencode-gateway-import";
import { errorMessage } from "@/lib/orpc-error";

export function ProviderOpenCodeImportDialog({
	open,
	onOpenChange,
	existingIds,
	onSave,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	existingIds: readonly string[];
	onSave: (
		gateways: Array<OpenCodeGatewayImport & { key: string }>,
	) => Promise<void>;
}) {
	const [source, setSource] = useState("");
	const [gateways, setGateways] = useState<OpenCodeGatewayImport[]>([]);
	const [keys, setKeys] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const close = () => {
		setSource("");
		setGateways([]);
		setKeys([]);
		setError(undefined);
		onOpenChange(false);
	};
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && !busy) close();
			}}
		>
			<DialogContent size="base">
				<DialogHeader>
					<DialogTitle>Import from OpenCode</DialogTitle>
					<DialogDescription>
						{gateways.length
							? "Check each gateway address and enter its API key. Tedix stores the keys encrypted."
							: "Paste opencode.json to preview its OpenAI-compatible gateways and models. Enter the keys separately."}
					</DialogDescription>
				</DialogHeader>
				<form
					className="grid gap-4"
					onSubmit={async (event) => {
						event.preventDefault();
						if (busy) return;
						setError(undefined);
						if (!gateways.length) {
							try {
								setGateways(parseOpenCodeGateways(source, existingIds));
							} catch (failure) {
								setError(
									failure instanceof Error
										? failure.message
										: "The file could not be read.",
								);
							}
							return;
						}
						if (!gateways.every((_, index) => keys[index]?.trim())) return;
						setBusy(true);
						try {
							await onSave(
								gateways.map((gateway, index) => ({
									...gateway,
									key: keys[index]!.trim(),
								})),
							);
							close();
						} catch (failure) {
							setError(
								errorMessage(failure, "The gateways could not be saved."),
							);
						} finally {
							setBusy(false);
						}
					}}
				>
					{gateways.length === 0 ? (
						<label className="grid gap-1.5">
							<Text role="label">opencode.json</Text>
							<Textarea
								autoComplete="off"
								spellCheck={false}
								rows={8}
								value={source}
								onChange={(event) => setSource(event.target.value)}
							/>
						</label>
					) : (
						<div className="grid gap-4">
							{gateways.map((gateway, index) => (
								<section
									key={gateway.name}
									className="grid gap-2 rounded-lg border border-kumo-hairline p-3"
								>
									<Text role="label" weight="medium">
										{gateway.name}
									</Text>
									<Text role="caption" tone="secondary" className="break-all">
										{gateway.baseUrl}
									</Text>
									{Object.keys(gateway.models).length ? (
										<ul className="grid gap-1">
											{Object.entries(gateway.models).map(([id, model]) => (
												<li key={id} className="break-all">
													<Text role="caption">
														{model.name ? `${model.name} (${id})` : id}
													</Text>
													{model.limit && (
														<Text role="caption" tone="secondary">
															{Object.entries(model.limit)
																.map(
																	([kind, tokens]) =>
																		`${formatCount(tokens)} ${kind} tokens`,
																)
																.join(" · ")}
														</Text>
													)}
												</li>
											))}
										</ul>
									) : (
										<Text role="caption" tone="secondary">
											No models listed
										</Text>
									)}
									<label className="grid gap-1.5">
										<Text role="label">{gateway.name} API key</Text>
										<Input
											type="password"
											size="sm"
											autoComplete="off"
											spellCheck={false}
											maxLength={10000}
											disabled={busy}
											value={keys[index] ?? ""}
											onChange={(event) => {
												const next = [...keys];
												next[index] = event.target.value;
												setKeys(next);
											}}
										/>
									</label>
								</section>
							))}
						</div>
					)}
					{error && (
						<Alert variant="destructive">
							<AlertDescription>{error}</AlertDescription>
						</Alert>
					)}
					<DialogFooter>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={close}
						>
							Cancel
						</Button>
						{gateways.length > 0 && (
							<Button
								type="button"
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() => {
									setGateways([]);
									setKeys([]);
									setError(undefined);
								}}
							>
								Back
							</Button>
						)}
						<Button
							type="submit"
							size="sm"
							loading={busy}
							disabled={
								busy ||
								(gateways.length
									? !gateways.every((_, index) => keys[index]?.trim())
									: !source.trim())
							}
						>
							{gateways.length ? "Import gateways" : "Preview gateways"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
