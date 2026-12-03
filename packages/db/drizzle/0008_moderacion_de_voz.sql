-- Moderación de voz (docs/05): silenciar o ensordecer en el servidor, mover de canal y
-- desconectar quedan en el registro de auditoría, como expulsar o banear.
ALTER TYPE "public"."audit_action" ADD VALUE 'member_voice_update';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'member_move';--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'member_disconnect';