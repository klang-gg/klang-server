-- El relleno automático de las estadísticas (docs/02, «Rellenar lo de antes»; octubre de 2026).
--
-- stats_guilds.backfilled_at: cuándo se acabó de contar lo de antes de las estadísticas
-- (mensajes y altas de los últimos 90 días). Nulo mientras no se ha hecho: la API lo lanza
-- sola, en segundo plano, la primera vez que alguien abre las estadísticas del servidor
-- (y la próxima vez que se abran si se cortó). Los servidores que ya tenían su fila al
-- desplegar quedan a nulo y se rellenan al abrirlas, sin ejecutar nada a mano.
ALTER TABLE "stats_guilds" ADD COLUMN "backfilled_at" timestamp with time zone;
