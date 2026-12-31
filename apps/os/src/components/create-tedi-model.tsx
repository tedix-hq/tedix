/** Launch Tedi — model catalog hook and model picker field. */

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { LoadError } from "@/components/kumo/alert";
import { FormField } from "@/components/kumo/forms/form-field";
import { Skeleton } from "@/components/kumo/skeleton";
import { ModelField } from "@/components/model-field";
import { Text } from "@/components/kumo/text";
import type { CreateTediForm } from "@/components/create-tedi-form";
import {
	isDesktopTry,
	isLocalAiUnavailable,
	isLocalSession,
	LOCAL_AI_UNAVAILABLE,
} from "@/lib/local-inference";
import { initialModelRef, modelsForNewSelection } from "@/lib/model-selection";
import { modelCatalogQueryOptions } from "@/lib/query-options/tedis";

export function useCreateTediModels(form: CreateTediForm, modelRef: string) {
	// Organization-scope catalog: no tedi exists yet, so the per-tedi filters are
	// deliberately absent from the chain rather than passing over an unread input.
	const modelCatalog = useQuery({
		...modelCatalogQueryOptions(),
		staleTime: 60_000,
	});
	const models = useMemo(
		() => modelsForNewSelection(modelCatalog.data?.models ?? []),
		[modelCatalog.data],
	);
	const selectedModel = models.find((model) => model.ref === modelRef);
	// Seed the picker from the projection's own effective routing answer, falling
	// back to the first ALLOWED model. Never a hardcoded ref. Read the form, not
	// the rendered `modelRef`: a duplicate fills its model in this same commit.
	useEffect(() => {
		if (form.state.values.model || models.length === 0) return;
		const fallback = initialModelRef(
			models,
			modelCatalog.data?.routing.modelRef,
		);
		if (fallback) form.setFieldValue("model", fallback);
	}, [models, modelCatalog.data, modelRef]);
	return { modelCatalog, models, selectedModel };
}

export function CreateTediModelField({
	form,
	modelCatalog,
	models,
}: ReturnType<typeof useCreateTediModels> & { form: CreateTediForm }) {
	return (
		<div className="min-w-0 space-y-2">
			<FormField
				form={form}
				name="model"
				label="Model"
				description={
					isLocalSession()
						? "What this tedi answers with. You can change it later. A local copy does not start repeating tasks on their day; use Tedix Cloud for those."
						: "What this tedi answers with, also in its repeating tasks. You can change it later."
				}
			>
				{(field, meta) =>
					modelCatalog.isPending ? (
						<div role="status">
							<span className="sr-only">Loading the model catalog…</span>
							<Skeleton className="h-9 w-full" />
						</div>
					) : (
						<ModelField
							id={meta.id}
							describedBy={meta.descriptionId}
							invalid={meta.invalid && meta.showErrors}
							disabled={models.length === 0}
							models={models}
							defaultRef={modelCatalog.data?.routing.modelRef}
							value={field.state.value}
							missingLabel={
								models.length === 0 ? "No models available" : undefined
							}
							onChange={field.handleChange}
						/>
					)
				}
			</FormField>
			{modelCatalog.error ? (
				<LoadError
					title="The model catalog could not be loaded"
					error={modelCatalog.error}
					onRetry={() => modelCatalog.refetch()}
					retrying={modelCatalog.isFetching}
				/>
			) : modelCatalog.isSuccess && models.length === 0 ? (
				<Text role="label" tone="secondary">
					No models are available.{" "}
					{isDesktopTry()
						? "Choose a model that can do tasks in Options at the top of the Tedix window."
						: isLocalAiUnavailable()
							? LOCAL_AI_UNAVAILABLE
							: "Ask an organization admin to enable a model."}
				</Text>
			) : null}
		</div>
	);
}
