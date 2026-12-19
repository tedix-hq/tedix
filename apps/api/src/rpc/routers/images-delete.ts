import {
	getEntityImageUrl,
	updateEntityImageUrl,
} from "@tedix/db/queries/entity-images";
import { deleteCfImage, extractImageId } from "../../lib/cf-images";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { authOs, authorizeEntityImage } from "./images-authorization";

export const deleteImageContract = authOs.delete.handler(
	async ({ context, input }) => {
		const { entityType, entityId } = input;
		const { env } = context;
		const organizationId = await authorizeEntityImage(
			context,
			entityType,
			entityId,
		);

		const currentUrl = await getEntityImageUrl(context.db, {
			entityType,
			entityId,
			organizationId,
		});
		const imageId = extractImageId(currentUrl);
		if (imageId) {
			await deleteCfImage(env, imageId).catch((error) => {
				console.warn("image_cloudflare_delete_failed", {
					entityType,
					entityId,
					exception: safeExceptionTopology(error),
				});
			});
		}
		await updateEntityImageUrl(context.db, {
			entityType,
			entityId,
			organizationId,
			url: null,
		});

		return { success: true };
	},
);
