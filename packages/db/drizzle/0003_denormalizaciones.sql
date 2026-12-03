-- Triggers de las dos denormalizaciones deliberadas de docs/02-modelo-de-datos.md.
--
-- Van en triggers y no en el código de aplicación por la razón que da el propio
-- documento: en cuanto hay dos caminos que dan de alta a un miembro o insertan un
-- mensaje, alguien se olvida de uno y el número se corrompe en silencio.

-- `guilds.member_count`
CREATE OR REPLACE FUNCTION sync_guild_member_count()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE guilds SET member_count = member_count + 1 WHERE id = NEW.guild_id;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE guilds SET member_count = member_count - 1 WHERE id = OLD.guild_id;
  END IF;

  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER guild_members_count
AFTER INSERT OR DELETE ON guild_members
FOR EACH ROW EXECUTE FUNCTION sync_guild_member_count();--> statement-breakpoint

-- `channels.last_message_id`
--
-- Es lo que hace que calcular los no leídos sea comparar dos enteros en vez de
-- contar filas de `messages`. Solo avanza: un mensaje que llega tarde por lo que sea
-- no puede hacer retroceder el marcador y resucitar como no leído todo lo posterior.
CREATE OR REPLACE FUNCTION sync_channel_last_message()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  UPDATE channels
  SET last_message_id = NEW.id
  WHERE id = NEW.channel_id
    AND (last_message_id IS NULL OR last_message_id < NEW.id);

  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER messages_last_message
AFTER INSERT ON messages
FOR EACH ROW EXECUTE FUNCTION sync_channel_last_message();
