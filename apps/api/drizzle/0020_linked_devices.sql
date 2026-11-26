CREATE TABLE "chat_device_adds" (
	"conversation_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "chat_device_adds_conversation_id_device_id_pk" PRIMARY KEY("conversation_id","device_id")
);
--> statement-breakpoint
CREATE TABLE "chat_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"secret_hash" text NOT NULL,
	"approved_at" timestamp,
	"revoked_at" timestamp,
	"legacy" boolean DEFAULT false NOT NULL,
	"link_code" text,
	"link_expires_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"last_seen_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "sender_device_id" uuid;--> statement-breakpoint
ALTER TABLE "mls_welcomes" ADD COLUMN "recipient_device_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_device_adds" ADD CONSTRAINT "chat_device_adds_conversation_id_chat_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."chat_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_device_adds" ADD CONSTRAINT "chat_device_adds_device_id_chat_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."chat_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chat_devices" ADD CONSTRAINT "chat_devices_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chat_devices_user_idx" ON "chat_devices" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "mls_welcomes" ADD CONSTRAINT "mls_welcomes_recipient_device_id_chat_devices_id_fk" FOREIGN KEY ("recipient_device_id") REFERENCES "public"."chat_devices"("id") ON DELETE cascade ON UPDATE no action;