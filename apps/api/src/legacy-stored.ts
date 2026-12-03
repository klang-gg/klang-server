/**
 * The `jsonb` still read with the Spanish names it had up to 0.0.19 (docs/17, the English
 * renaming, rule 2): only the staff's audit log, for good. Everything else is written and read
 * as it is: migrations 0061 and 0063 left the Spanish keys out of `notifications.data`,
 * `audit_logs.changes`, `reports.snapshot` and `themes.data` (docs/07, dropping the Spanish
 * aliases, step 1).
 */
import { fromLegacyKeys, type LegacyKeyMap } from '@klang/shared';

/** The staff's audit log (`staff_audit_logs.details`), English → Spanish. */
const STAFF_DETAILS_LEGACY_KEYS: LegacyKeyMap = {
  before: 'antes',
  after: 'despues',
  count: 'cantidad',
  maxUses: 'usosMaximos',
  validDays: 'diasDeValidez',
  note: 'nota',
  block: 'bloqueo',
  sanction: 'sancion',
  type: 'tipo',
  value: 'valor',
  number: 'numero',
  what: 'que',
  page: 'pagina',
  cover: 'portada',
  investigations: 'investigaciones',
  investigation: 'investigacion',
  cursor: 'antesDe',
  hours: 'horas',
  signupBlocks: 'bloqueosDeAlta',
  liftedSignupBlocks: 'bloqueosDeAltaLevantados',
  report: 'reporte',
  deletedFromStorage: 'borradaDelAlmacenamiento',
  role: 'rol',
  user: 'persona',
  server: 'servidor',
  order: 'pedido',
  amount: 'importe',
  currency: 'moneda',
  reason: 'motivo',
  subscription: 'suscripcion',
  grant: 'concesion',
  until: 'hasta',
  fromDiscord: 'deDiscord',
};

/**
 * `staff_audit_logs.details`, with the English names. The table is append-only (a trigger
 * refuses any UPDATE): no migration rewrote it, its rows from before 0.0.20 keep the Spanish
 * keys (and those of 0.0.20, both), so this reading stays for good.
 */
export function readStaffDetails(value: unknown): Record<string, unknown> | null {
  return fromLegacyKeys<Record<string, unknown> | null>(value, STAFF_DETAILS_LEGACY_KEYS);
}
