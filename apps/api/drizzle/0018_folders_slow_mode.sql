ALTER TABLE "chat_conversations" ADD COLUMN "slow_mode_sec" integer;--> statement-breakpoint
ALTER TABLE "chat_members" ADD COLUMN "last_sent_at" timestamp;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "chat_folders" jsonb DEFAULT '[]'::jsonb NOT NULL;