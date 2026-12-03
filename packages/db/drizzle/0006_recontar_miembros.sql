-- La API sumaba y restaba `member_count` a mano además del trigger de 0003, así que
-- cada alta y cada baja contaban doble. Arreglado el código, se rehace el contador
-- de todos los servidores desde las filas reales una sola vez.
UPDATE guilds g
SET member_count = (SELECT count(*) FROM guild_members m WHERE m.guild_id = g.id)
WHERE g.type = 'server';
