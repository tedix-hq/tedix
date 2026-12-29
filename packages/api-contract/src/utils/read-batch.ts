/** Where the OS sends the reads that start together, as one request. */
export const READ_BATCH_PATH = "/rpc/__batch__";
/** Reads one batch may carry; each one runs with its own access check. */
export const READ_BATCH_MAX_SIZE = 10;
