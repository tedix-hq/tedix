export const T3_CHAT_NAME = "T3 Code";

/**
 * The note that opens a T3 Code conversation saved earlier through the ChatGPT
 * format. Its speakers were stored as ChatGPT. Only this exact note at the start
 * of the first message counts; the rest of the text never changes the source.
 */
const PROVENANCE_NOTICE =
	/^T3 Code · [^\n]+ · \d+\/\d+\r?\n\r?\nPrivate history imported from T3 Code using the ChatGPT export format\. Speaker labels reflect the import format\./;

export function hasT3ProvenanceNotice(firstMessage: string) {
	return PROVENANCE_NOTICE.test(firstMessage);
}
