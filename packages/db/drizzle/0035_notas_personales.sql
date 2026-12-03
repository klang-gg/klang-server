-- Notas personales (docs/02, «user_notes»; octubre de 2026): lo que cada persona se
-- apunta sobre otra, como en Discord. Solo la ve quien la escribe.
--
-- La PK (owner_id, target_id) es el único índice: se lee por ella al abrir un perfil y se
-- exporta por su prefijo. Una nota vacía no se guarda (se borra la fila), y el CHECK ata
-- el largo a 1-256 caracteres, como el esquema de la ruta.
CREATE TABLE "user_notes" (
	"owner_id" bigint NOT NULL,
	"target_id" bigint NOT NULL,
	"note" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_notes_owner_id_target_id_pk" PRIMARY KEY("owner_id","target_id"),
	CONSTRAINT "user_notes_note_length" CHECK (char_length("user_notes"."note") BETWEEN 1 AND 256)
);
--> statement-breakpoint
ALTER TABLE "user_notes" ADD CONSTRAINT "user_notes_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_notes" ADD CONSTRAINT "user_notes_target_id_users_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;