-- Encuestas en los mensajes (docs/02, «Encuestas»; octubre de 2026).
--
-- 1. polls: la encuesta de un mensaje (pregunta, respuestas en jsonb, una o varias,
--    cuándo cierra y cuándo se cerró), con un índice parcial de las abiertas por
--    expires_at para el barrido que las cierra al vencer.
-- 2. poll_votes: un voto por persona y respuesta. La PK (message_id, answer_id, user_id)
--    es también el recuento y la lista de quién ha votado cada respuesta; el índice
--    (user_id, message_id), lo que ha votado quien mira y el RGPD.
-- Sin FK a messages (particionada), como reactions: se borran con el mensaje.
CREATE TABLE "poll_votes" (
	"message_id" bigint NOT NULL,
	"answer_id" smallint NOT NULL,
	"user_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "poll_votes_message_id_answer_id_user_id_pk" PRIMARY KEY("message_id","answer_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "polls" (
	"message_id" bigint PRIMARY KEY NOT NULL,
	"channel_id" bigint NOT NULL,
	"guild_id" bigint NOT NULL,
	"question" text NOT NULL,
	"answers" jsonb NOT NULL,
	"allow_multiselect" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_message_id_polls_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."polls"("message_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "poll_votes" ADD CONSTRAINT "poll_votes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polls" ADD CONSTRAINT "polls_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polls" ADD CONSTRAINT "polls_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "poll_votes_user_id_idx" ON "poll_votes" USING btree ("user_id","message_id");--> statement-breakpoint
CREATE INDEX "polls_abiertas_idx" ON "polls" USING btree ("expires_at") WHERE "polls"."ended_at" IS NULL;