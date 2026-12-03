-- Llamadas en DMs y grupos (docs/02, docs/05): el mensaje `call_started` apunta al
-- terminar cuándo acabó y quién entró. Nulas en el resto de mensajes. En la tabla
-- particionada, ADD COLUMN se propaga solo a todas las particiones.
ALTER TABLE "messages" ADD COLUMN "call_ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "call_participant_ids" bigint[];