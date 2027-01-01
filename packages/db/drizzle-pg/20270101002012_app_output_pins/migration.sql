CREATE TABLE "os_gadget_output_pins" (
	"organization_id" text,
	"output_id" text,
	"revision_id" text,
	"gadget_id" text,
	"created_at" text NOT NULL,
	CONSTRAINT "os_gadget_output_pins_pkey" PRIMARY KEY("organization_id","output_id","revision_id","gadget_id")
);
--> statement-breakpoint
CREATE INDEX "os_gadget_output_pins_gadget_idx" ON "os_gadget_output_pins" ("gadget_id");--> statement-breakpoint
ALTER TABLE "os_gadget_output_pins" ADD CONSTRAINT "os_gadget_output_pins_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "os_gadget_output_pins" ADD CONSTRAINT "os_gadget_output_pins_gadget_id_os_gadgets_id_fk" FOREIGN KEY ("gadget_id") REFERENCES "os_gadgets"("id") ON DELETE CASCADE;