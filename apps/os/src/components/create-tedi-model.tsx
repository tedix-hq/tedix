/** Launch Tedi — model catalog hook and model picker field. */

import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { FormSelect } from "@/components/forms/form-select";
import { LoadError } from "@/components/kumo/alert";
import { FormField } from "@/components/kumo/forms/form-field";
import { SelectItem } from "@/components/kumo/select";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import {
	modelDenialText,
	type CreateTediForm,
} from "@/components/create-tedi-form";
import {
	initialModelRef,
	modelPayerLabel,
	modelsForNewSelection,
} from "@/lib/model-selection";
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
	const modelOptions = useMemo(
		() =>
			models.map((model) => ({
				...model,
				value: model.ref,
				label: `${model.label}${model.allowed ? ` — ${modelPayerLabel(model)}` : " — unavailable"}`,
			})),
		[models],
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
	return { modelCatalog, models, modelOptions, selectedModel };
}

export function CreateTediModelField({
	form,
	modelCatalog,
	models,
	modelOptions,
	selectedModel,
}: ReturnType<typeof useCreateTediModels> & { form: CreateTediForm }) {
	return (
		<div className="min-w-0 space-y-2">
			<FormField
				form={form}
				name="model"
				label="Model"
				description="Choose an allowed model from the organization catalog."
			>
				{(field, meta) =>
					modelCatalog.isPending ? (
						<div role="status">
							<span className="sr-only">Loading the model catalog…</span>
							<Skeleton className="h-9 w-full" />
						</div>
					) : (
						<FormSelect
							field={field}
							{...meta}
							disabled={models.length === 0}
							placeholder={
								models.length === 0 ? "No models available" : "Choose a model"
							}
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
					No models are available. Ask an organization admin to enable a model.
				</Text>
			) : selectedModel && !selectedModel.allowed ? (
				<Text role="label" className="text-kumo-danger">
					{modelDenialText(selectedModel)}
				</Text>
			) : null}
		</div>
	);
}
