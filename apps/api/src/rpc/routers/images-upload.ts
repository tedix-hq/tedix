import {
	getEntityImageUrl,
	updateEntityImageUrl,
} from "@tedix/db/queries/entity-images";
import {
	buildDeliveryUrl,
	deleteCfImage,
	extractImageId,
	getCfImage,
	requestDirectUpload,
	uploadImageBytes,
} from "../../lib/cf-images";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	authOs,
	authorizeEntityImage,
	type EntityType,
} from "./images-authorization";

/** Server-side upload for programmatic callers. */
export const uploadImageContract = authOs.upload.handler(
	async ({ context, input }) => {
		const { entityType, entityId, fileData, contentType, filename } = input;
		const { env } = context;
		const organizationId = await authorizeEntityImage(
			context,
			entityType,
			entityId,
		);
		const target = { entityType, entityId, organizationId };

		let decoded: string;
		try {
			decoded = atob(fileData);
		} catch {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"fileData must be valid base64",
			);
		}
		const bytes = Uint8Array.from(decoded, (c) => c.charCodeAt(0));
		const { id } = await uploadImageBytes(env, bytes.buffer as ArrayBuffer, {
			filename,
			contentType,
			metadata: target,
		});

		const url = await replaceEntityImage(context, target, id);
		return { url, key: id };
	},
);

export const requestUploadContract = authOs.requestUpload.handler(
	async ({ context, input }) => {
		const { entityType, entityId } = input;
		const { env } = context;
		const organizationId = await authorizeEntityImage(
			context,
			entityType,
			entityId,
		);

		const { id, uploadURL } = await requestDirectUpload(env, {
			metadata: { entityType, entityId, organizationId },
		});

		return { imageId: id, uploadURL };
	},
);

export const confirmUploadContract = authOs.confirmUpload.handler(
	async ({ context, input }) => {
		const { entityType, entityId, imageId } = input;
		const { env } = context;
		const organizationId = await authorizeEntityImage(
			context,
			entityType,
			entityId,
		);

		// Confirm the Direct Creator Upload actually landed before we bind it.
		const image = await getCfImage(env, imageId);
		if (!image) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Uploaded image not found; the upload may not have completed",
			);
		}

		if (
			image.meta?.entityType !== entityType ||
			image.meta?.entityId !== entityId ||
			image.meta?.organizationId !== organizationId
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Image was not uploaded for this entity",
			);
		}

		const url = await replaceEntityImage(
			context,
			{ entityType, entityId, organizationId },
			imageId,
		);
		return { url, imageId };
	},
);

async function replaceEntityImage(
	{ db, env }: BaseContext,
	target: { entityType: EntityType; entityId: string; organizationId: string },
	imageId: string,
): Promise<string> {
	const previousId = extractImageId(await getEntityImageUrl(db, target));
	if (previousId && previousId !== imageId) {
		await deleteCfImage(env, previousId).catch(() => {});
	}

	const url = buildDeliveryUrl(env.CF_ACCOUNT_HASH, imageId);
	await updateEntityImageUrl(db, { ...target, url });
	return url;
}
