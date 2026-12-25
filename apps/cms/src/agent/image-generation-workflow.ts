import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";
import type { AppBindings } from "../types";
import { mediaUpload } from "./cms-proxy-media";
import type { CmsProxyContext } from "./cms-proxy-runtime";
import {
	attachGeneratedImage,
	generatedImageFilename,
	inspectGeneratedImage,
	readUploadedImage,
} from "./image-generation-media";
import {
	loadTenantDefaults,
	prepareImagePrompt,
} from "./image-generation-prompt";
import { recordImagePhase } from "./image-generation-status";
import type {
	ImageGenerationResult,
	ImageGenerationWorkflowParams,
} from "./image-generation-types";

export class ImageGenerationWorkflow extends WorkflowEntrypoint<
	AppBindings,
	ImageGenerationWorkflowParams
> {
	async run(
		event: WorkflowEvent<ImageGenerationWorkflowParams>,
		step: WorkflowStep,
	): Promise<ImageGenerationResult> {
		return withCoreStore(
			this.env,
			() => this.runInner(event, step),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private async runInner(
		event: WorkflowEvent<ImageGenerationWorkflowParams>,
		step: WorkflowStep,
	): Promise<ImageGenerationResult> {
		const params = event.payload;
		const jobId = event.instanceId;
		await recordImagePhase(this.env.SITE_BUILDER_STORAGE, {
			jobId,
			orgSlug: params.orgSlug,
			phase: "queued",
			status: "queued",
			message: "Image generation queued",
		});

		try {
			const defaults = await step.do(
				"load-tenant-image-defaults",
				{ retries: { limit: 2, delay: "2 seconds" }, timeout: "20 seconds" },
				() =>
					withCoreStore(this.env, () =>
						loadTenantDefaults(coreQueryDb(this.env), params.orgSlug),
					),
			);
			const { prompt, model, apiAspectRatio } = prepareImagePrompt(
				params,
				defaults,
			);
			await recordImagePhase(this.env.SITE_BUILDER_STORAGE, {
				jobId,
				orgSlug: params.orgSlug,
				phase: "prompt",
				status: "running",
				message: "Prompt prepared",
				details: {
					model,
					role: params.role,
					aspectRatio: params.aspectRatio,
					apiAspectRatio,
				},
			});

			const generated = await step.do(
				"generate-image",
				{ retries: { limit: 1, delay: "5 seconds" }, timeout: "2 minutes" },
				async () => {
					const result = await this.env.API_SERVICE.generateCmsModel({
						modality: "image",
						orgSlug: params.orgSlug,
						jobId,
						model,
						prompt,
						aspectRatio: apiAspectRatio,
					});
					if (result.modality !== "image")
						throw new Error("CMS model returned an unexpected response");
					return result;
				},
			);
			const { size, dimensions } = inspectGeneratedImage(
				generated.dataBase64,
				generated.mimeType,
			);
			await recordImagePhase(this.env.SITE_BUILDER_STORAGE, {
				jobId,
				orgSlug: params.orgSlug,
				phase: "generated",
				status: "running",
				message: "Image generated",
				details: {
					mimeType: generated.mimeType,
					size,
					...dimensions,
				},
			});

			const filename = generatedImageFilename(
				params,
				jobId,
				generated.mimeType,
			);
			const alt = params.alt ?? params.title ?? params.prompt;
			const cmsCtx: CmsProxyContext = {
				orgSlug: params.orgSlug,
				forwardedAuth: undefined,
				serviceApiKey: undefined,
				internalAuthToken: this.env.CMS_INTERNAL_AUTH_TOKEN,
				environment: this.env.ENVIRONMENT || "production",
				cmsDispatch: this.env.CMS_DISPATCH,
			};
			const uploadResult = await step.do(
				"upload-media",
				{ retries: { limit: 2, delay: "2 seconds" }, timeout: "45 seconds" },
				() =>
					withCoreStore(this.env, () =>
						mediaUpload(cmsCtx, {
							filename,
							mimeType: generated.mimeType,
							dataBase64: generated.dataBase64,
							alt,
							caption: params.caption,
						}),
					),
			);
			const { media, mediaValue } = readUploadedImage(uploadResult, {
				...dimensions,
				alt,
				mimeType: generated.mimeType,
			});

			let attached: ImageGenerationResult["attached"];
			const target = params.attachTo;
			if (target) {
				const fieldName = target.fieldName ?? "featured_image";

				await step.do(
					"attach-to-content",
					{ retries: { limit: 0, delay: "2 seconds" }, timeout: "45 seconds" },
					() =>
						withCoreStore(this.env, () =>
							attachGeneratedImage(cmsCtx, target, mediaValue),
						),
				);

				attached = {
					collection: target.collection,
					id: target.id,
					fieldName,
					updateSeoOgImage: Boolean(target.updateSeoOgImage),
				};
			}

			const result: ImageGenerationResult = {
				model: generated.model ?? model ?? "unknown",
				prompt,
				mimeType: generated.mimeType,
				filename,
				...dimensions,
				media,
				mediaValue,
				attached,
			};
			await recordImagePhase(this.env.SITE_BUILDER_STORAGE, {
				jobId,
				orgSlug: params.orgSlug,
				phase: "complete",
				status: "complete",
				message: "Image generated and stored in Emdash media",
				result,
			});
			return result;
		} catch (err) {
			const message = "Image generation failed";
			await recordImagePhase(this.env.SITE_BUILDER_STORAGE, {
				jobId,
				orgSlug: params.orgSlug,
				phase: "failed",
				status: "failed",
				message,
				error: message,
			});
			throw err;
		}
	}
}
