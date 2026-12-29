import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { describeProviderTest } from "@/lib/runner-policy-diff";
import type { ProviderTestRun } from "./coding-models-shared";

export function TestResult({
	test,
	provider,
	canEdit,
	busy,
	onAddModels,
	onReplace,
}: {
	test: ProviderTestRun;
	provider: RunnerProvider;
	canEdit: boolean;
	busy: boolean;
	onAddModels: (slugs: string[]) => void;
	/** Opens the form for a new key; offered when the provider refused this one. */
	onReplace?: () => void;
}) {
	const [picked, setPicked] = useState<Set<string>>(new Set());
	if (test.running)
		return (
			<Alert role="status">
				<AlertTitle>Testing the connection…</AlertTitle>
				<AlertDescription>
					Tedix makes one short call through {provider.name}.
				</AlertDescription>
			</Alert>
		);
	if (test.error)
		return (
			<Alert variant="destructive" role="status">
				<AlertTitle>The test did not run</AlertTitle>
				<AlertDescription>{test.error}</AlertDescription>
			</Alert>
		);
	if (!test.result) return null;
	const { status, models, calledModel } = test.result;
	const newModels = models.filter((model) => !(model in provider.models));
	return (
		<Alert variant={status === "ok" ? "default" : "destructive"} role="status">
			<AlertTitle>
				{status === "ok" ? "Connection works" : "Test failed"}
			</AlertTitle>
			<AlertDescription className="grid gap-2">
				{(status !== "ok" || !calledModel || models.length > 0) && (
					<span>{describeProviderTest(status, models.length)}</span>
				)}
				{status === "ok" && calledModel && (
					<span>Test call used {calledModel}.</span>
				)}
				{status === "auth_failed" && canEdit && onReplace && (
					<div>
						<Button
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={onReplace}
						>
							Replace key
						</Button>
					</div>
				)}
				{canEdit && newModels.length > 0 && (
					<>
						<div className="grid max-h-48 gap-1.5 overflow-y-auto">
							{newModels.map((model) => (
								<Checkbox
									key={model}
									label={model}
									checked={picked.has(model)}
									disabled={busy}
									onCheckedChange={(checked) =>
										setPicked((current) => {
											const next = new Set(current);
											if (checked) next.add(model);
											else next.delete(model);
											return next;
										})
									}
								/>
							))}
						</div>
						<div>
							<Button
								size="sm"
								disabled={busy || picked.size === 0}
								onClick={() => {
									onAddModels([...picked]);
									setPicked(new Set());
								}}
							>
								Turn on {picked.size || ""}{" "}
								{picked.size === 1 ? "model" : "models"}
							</Button>
						</div>
					</>
				)}
			</AlertDescription>
		</Alert>
	);
}
