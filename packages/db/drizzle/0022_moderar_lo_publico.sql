-- Lo que el equipo quita de lo que se ve en público (docs/02, `staff_audit_logs`; docs/09):
-- el banner de un perfil, el banner y el icono de un servidor, la biografía y el nombre
-- para mostrar. Solo valores nuevos del registro del equipo: nada más cambia de forma.
ALTER TYPE "public"."staff_action" ADD VALUE 'banner_remove';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'guild_banner_remove';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'guild_icon_remove';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'bio_remove';--> statement-breakpoint
ALTER TYPE "public"."staff_action" ADD VALUE 'display_name_reset';
