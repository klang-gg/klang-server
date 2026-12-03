-- Los apodos por servidor (docs/02, «Apodos»; octubre de 2026): su acción en el registro de
-- auditoría, `member_update` con `changes.nick` (de y a), como Discord. La columna
-- `guild_members.nickname` ya existía.
--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'member_update';
