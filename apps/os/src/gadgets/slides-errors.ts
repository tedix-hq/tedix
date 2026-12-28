import { errorMessage } from "@tedix/worker-kit/error-message";

export const isSlidesAccessDenied = (error: unknown) =>
	/denied|forbidden|not_permitted/i.test(errorMessage(error));
