CREATE TYPE "public"."channel_type" AS ENUM('text', 'voice', 'category');--> statement-breakpoint
CREATE TYPE "public"."guild_type" AS ENUM('dm', 'group', 'server');--> statement-breakpoint
CREATE TYPE "public"."message_notifications" AS ENUM('all', 'mentions');--> statement-breakpoint
CREATE TYPE "public"."relationship_type" AS ENUM('pending_outgoing', 'pending_incoming', 'friend', 'blocked');--> statement-breakpoint
CREATE TYPE "public"."message_type" AS ENUM('default', 'reply', 'member_join', 'call_started', 'pin');--> statement-breakpoint
CREATE TABLE "attachments" (
	"id" bigint PRIMARY KEY NOT NULL,
	"message_id" bigint,
	"uploader_id" bigint NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"r2_key" text NOT NULL,
	"placeholder" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "channels" (
	"id" bigint PRIMARY KEY NOT NULL,
	"guild_id" bigint NOT NULL,
	"type" "channel_type" NOT NULL,
	"name" text NOT NULL,
	"topic" text,
	"position" integer DEFAULT 0 NOT NULL,
	"parent_id" bigint,
	"rate_limit_per_user" integer DEFAULT 0 NOT NULL,
	"nsfw" boolean DEFAULT false NOT NULL,
	"bitrate" integer,
	"user_limit" integer,
	"last_message_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "guild_members" (
	"guild_id" bigint NOT NULL,
	"user_id" bigint NOT NULL,
	"nickname" text,
	"avatar_url" text,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"muted_until" timestamp with time zone,
	"is_deafened_by_server" boolean DEFAULT false NOT NULL,
	CONSTRAINT "guild_members_guild_id_user_id_pk" PRIMARY KEY("guild_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "guilds" (
	"id" bigint PRIMARY KEY NOT NULL,
	"type" "guild_type" NOT NULL,
	"name" text,
	"icon_url" text,
	"owner_id" bigint,
	"system_channel_id" bigint,
	"default_message_notifications" "message_notifications" DEFAULT 'all' NOT NULL,
	"tier" smallint DEFAULT 0 NOT NULL,
	"tier_expires_at" timestamp with time zone,
	"member_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reactions" (
	"message_id" bigint NOT NULL,
	"user_id" bigint NOT NULL,
	"emoji" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reactions_message_id_user_id_emoji_pk" PRIMARY KEY("message_id","user_id","emoji")
);
--> statement-breakpoint
CREATE TABLE "read_states" (
	"user_id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"last_read_message_id" bigint,
	"mention_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "read_states_user_id_channel_id_pk" PRIMARY KEY("user_id","channel_id")
);
--> statement-breakpoint
CREATE TABLE "relationships" (
	"user_id" bigint NOT NULL,
	"target_id" bigint NOT NULL,
	"type" "relationship_type" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relationships_user_id_target_id_pk" PRIMARY KEY("user_id","target_id")
);
--> statement-breakpoint
-- `messages` va particionada por rango de id, una partición por mes.
-- Se puede porque el snowflake lleva el timestamp dentro: el id ya ordena por tiempo
-- y acota por fecha. Drizzle no sabe generar PARTITION BY, así que va a mano.
-- La clave primaria puede ser solo `id` porque id ES la clave de partición.
CREATE TABLE "messages" (
	"id" bigint NOT NULL,
	"channel_id" bigint NOT NULL,
	"guild_id" bigint NOT NULL,
	"author_id" bigint,
	"type" "message_type" DEFAULT 'default' NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"reply_to_id" bigint,
	"mentions_everyone" boolean DEFAULT false NOT NULL,
	"mention_user_ids" bigint[] DEFAULT '{}' NOT NULL,
	"mention_role_ids" bigint[] DEFAULT '{}' NOT NULL,
	"flags" integer DEFAULT 0 NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	PRIMARY KEY ("id")
) PARTITION BY RANGE ("id");
--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_uploader_id_users_id_fk" FOREIGN KEY ("uploader_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channels" ADD CONSTRAINT "channels_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_members" ADD CONSTRAINT "guild_members_guild_id_guilds_id_fk" FOREIGN KEY ("guild_id") REFERENCES "public"."guilds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guild_members" ADD CONSTRAINT "guild_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "guilds" ADD CONSTRAINT "guilds_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reactions" ADD CONSTRAINT "reactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "read_states" ADD CONSTRAINT "read_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "read_states" ADD CONSTRAINT "read_states_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "relationships" ADD CONSTRAINT "relationships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "relationships" ADD CONSTRAINT "relationships_target_id_users_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attachments_message_id_idx" ON "attachments" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "channels_guild_id_idx" ON "channels" USING btree ("guild_id");--> statement-breakpoint
CREATE INDEX "guild_members_user_id_idx" ON "guild_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "messages_channel_id_id_idx" ON "messages" USING btree ("channel_id","id" DESC NULLS LAST);--> statement-breakpoint
-- Crea la partición mensual de `messages` si no existe.
--
-- Los límites se calculan desde el propio snowflake: (ms - EPOCH) << 22, con el
-- EPOCH de docs/02-modelo-de-datos.md. Así la partición de un mes contiene
-- exactamente los mensajes de ese mes sin mirar ninguna columna de fecha.
--
-- Las fechas se interpretan en UTC a propósito: si dependieran de la zona horaria de
-- la sesión, dos conexiones distintas crearían particiones con límites distintos.
CREATE OR REPLACE FUNCTION create_messages_partition(month_start date)
RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  snowflake_epoch_ms constant bigint := 1735689600000;
  next_month date := (month_start + interval '1 month')::date;
  from_id bigint;
  to_id bigint;
  partition_name text := 'messages_' || to_char(month_start, 'YYYY_MM');
BEGIN
  from_id := ((extract(epoch from (month_start::timestamp AT TIME ZONE 'UTC')) * 1000)::bigint
              - snowflake_epoch_ms) << 22;
  to_id := ((extract(epoch from (next_month::timestamp AT TIME ZONE 'UTC')) * 1000)::bigint
            - snowflake_epoch_ms) << 22;

  IF from_id < 0 THEN
    RAISE EXCEPTION 'El mes % es anterior al EPOCH de los snowflakes.', month_start;
  END IF;

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS %I PARTITION OF messages FOR VALUES FROM (%s) TO (%s)',
    partition_name, from_id, to_id
  );

  RETURN partition_name;
END;
$$;--> statement-breakpoint
-- El mes en curso y el siguiente. De ahí en adelante lo hace el cron.
SELECT create_messages_partition(date_trunc('month', now() AT TIME ZONE 'UTC')::date);--> statement-breakpoint
SELECT create_messages_partition((date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month')::date);
