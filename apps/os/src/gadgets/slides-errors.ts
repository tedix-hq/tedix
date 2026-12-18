export const reason = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

export const isSlidesAccessDenied = (error: unknown) =>
	/denied|forbidden|not_permitted/i.test(reason(error));
