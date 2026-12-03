-- Clientes modificados (docs/02, «Clientes modificados»; octubre de 2026): una fila por cuenta
-- cuya app se ha visto modificada, con las señales de la última vez, la primera y la última.
-- Solo se apunta y se avisa: no bloquea ni sanciona nada. Al crearse no tiene ninguna fila.
CREATE TABLE "modified_clients" (
	"user_id" bigint PRIMARY KEY NOT NULL,
	"signals" text[] NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modified_clients_signals_not_empty" CHECK (cardinality("modified_clients"."signals") > 0)
);
--> statement-breakpoint
ALTER TABLE "modified_clients" ADD CONSTRAINT "modified_clients_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- El listado del panel: de la última vez más reciente a la más antigua, por cursor.
CREATE INDEX "modified_clients_last_seen_idx" ON "modified_clients" USING btree ("last_seen_at" DESC NULLS LAST,"user_id" DESC NULLS LAST);