-- Pasar un ticket a otra persona del equipo (docs/02, «Tickets»; octubre de 2026): su
-- acción en el registro de auditoría. La línea del canal es un ticket_event más
-- (action 'transferred', en el jsonb): no toca la tabla de mensajes.
--> statement-breakpoint
ALTER TYPE "public"."audit_action" ADD VALUE 'ticket_transfer';
