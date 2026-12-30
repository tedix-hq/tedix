-- Search by meaning is gone and no running code reads or writes these vectors.
-- They were made from memory text; the memories themselves are untouched.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
DROP TABLE "memory_fact_vectors";
