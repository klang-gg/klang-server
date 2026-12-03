-- El catálogo de juegos en el panel del equipo (docs/02, «Lo que fija el equipo»): las
-- marcas de lo que el equipo ha tocado a mano, que el barrido semanal respeta, el juego
-- oculto y las acciones nuevas del registro del equipo. Todo NULL al empezar.
ALTER TYPE "public"."staff_action" ADD VALUE 'game_create';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'game_update';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'game_task_start';--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "edited_by_staff_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "cover_by_staff_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "games" ADD COLUMN "hidden_at" timestamp with time zone;
