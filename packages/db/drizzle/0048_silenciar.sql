-- Silenciar un canal de servidor (docs/02, `read_states`): hasta cuándo lo tiene silenciado
-- esta persona. NULL o en el pasado, no lo está. El de un servidor, un MD o un grupo va en
-- `guild_members.muted_until`, que existe desde la 0002 y ya es NULL en todas las filas.
ALTER TABLE "read_states" ADD COLUMN "muted_until" timestamp with time zone;
