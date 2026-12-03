-- El idioma de la cuenta (docs/02, docs/00 «Idiomas»): nulo es «como el dispositivo», que
-- es lo que tiene quien no ha elegido. Hasta ahora la columna valía 'es' para todo el
-- mundo sin que nadie lo hubiera elegido (la app solo hablaba español), así que esas
-- filas pasan a seguir al dispositivo: quien abra la app en inglés la verá en inglés.
ALTER TABLE "user_settings" ALTER COLUMN "locale" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "user_settings" ALTER COLUMN "locale" DROP NOT NULL;--> statement-breakpoint
UPDATE "user_settings" SET "locale" = NULL WHERE "locale" = 'es';
