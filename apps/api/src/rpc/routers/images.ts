import { imagesOs } from "./images-authorization";
import { backfillContract } from "./images-backfill";
import { deleteImageContract } from "./images-delete";
import {
	confirmUploadContract,
	requestUploadContract,
	uploadImageContract,
} from "./images-upload";

export const imagesContractRouter = imagesOs.router({
	upload: uploadImageContract,
	requestUpload: requestUploadContract,
	confirmUpload: confirmUploadContract,
	delete: deleteImageContract,
	backfill: backfillContract,
});
