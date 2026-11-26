ALTER TABLE "chat_members" ADD COLUMN "receipt_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_members" ADD COLUMN "delivered_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Every read was shared before this migration, so the shared position starts where the private one is.
UPDATE "chat_members" SET "receipt_seq" = "last_read_seq", "delivered_seq" = "last_read_seq";
