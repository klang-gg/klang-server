-- Aislar temporalmente a un miembro (el «timeout» de Discord; docs/02 y docs/04, «Aislados»;
-- octubre de 2026).
--
-- 1. La acción del registro de auditoría: aislar o quitar el aislamiento.
-- 2. guild_members.communication_disabled_until: hasta cuándo está aislada la persona. Nula
--    o en el pasado, no lo está; caduca sola, comparando con la hora. Sin índice: siempre se
--    lee con la fila del miembro, por su clave.
ALTER TYPE "public"."audit_action" ADD VALUE 'member_timeout';--> statement-breakpoint
ALTER TABLE "guild_members" ADD COLUMN "communication_disabled_until" timestamp with time zone;
