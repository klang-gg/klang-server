-- Los mensajes guardados (docs/02, «saved_messages»; Klang 0.0.19, 25 de octubre de 2026):
-- una referencia al mensaje por persona, 500 como mucho y gratis en todos los planes. Sin FK
-- a messages, que está particionada (como reactions); la de users va en cascada, así que se
-- van con la cuenta.
CREATE TABLE "saved_messages" (
	"id" bigint PRIMARY KEY NOT NULL,
	"user_id" bigint NOT NULL,
	"message_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "saved_messages" ADD CONSTRAINT "saved_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "saved_messages_user_id_message_id_idx" ON "saved_messages" USING btree ("user_id","message_id");--> statement-breakpoint
CREATE INDEX "saved_messages_user_id_id_idx" ON "saved_messages" USING btree ("user_id","id" DESC NULLS LAST);