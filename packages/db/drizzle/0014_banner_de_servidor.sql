-- El banner de un servidor (docs/02, docs/06): la imagen de arriba de su lista de
-- canales. Solo se sube con Tier 1 o más; si el servidor baja de tier se queda aquí y
-- deja de verse. Nulo en DMs y grupos.
ALTER TABLE "guilds" ADD COLUMN "banner_url" text;
