-- Klang cobra en dólares (USD) desde octubre de 2026 (docs/06): la moneda por defecto de
-- las suscripciones pasa de 'eur' a 'usd'. Solo cambia el valor por defecto: las filas que
-- ya hay no se convierten (son pruebas del sandbox) y conservan la moneda que mandó Polar.
ALTER TABLE "guild_subscriptions" ALTER COLUMN "currency" SET DEFAULT 'usd';--> statement-breakpoint
ALTER TABLE "subscriptions" ALTER COLUMN "currency" SET DEFAULT 'usd';
