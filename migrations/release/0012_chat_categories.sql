CREATE TABLE public."chat_categories" (
	"organization_id" integer PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"categories" jsonb NOT NULL,
	CONSTRAINT "chat_categories_bounded" CHECK (jsonb_typeof("chat_categories"."categories") = 'array' AND jsonb_array_length("chat_categories"."categories") <= 16)
);
--> statement-breakpoint
ALTER TABLE public."chat_categories" ADD CONSTRAINT "chat_categories_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON public.chat_categories TO dcart_app;
