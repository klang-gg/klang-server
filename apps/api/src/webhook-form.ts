/**
 * The JSON a `multipart/form-data` body carries (Klang 0.0.23, docs/02; files since 0.0.27, U7):
 * Discord's libraries send a message with files that way, and some always send forms, even
 * without files, with the JSON in a `payload_json` field. The form itself is read as it arrives
 * (multipart.ts); its files go to storage (attachment-uploads.ts). This turns its text fields into
 * the body a route validates.
 */
import { parseJsonBody } from '@klang/bot-api';

export interface MultipartForm {
  /** The text fields, by name (the last one wins if repeated). */
  readonly fields: ReadonlyMap<string, string>;
  /** How many parts were files (with a `filename`). */
  readonly files: number;
}

/**
 * The body a form carries: `payload_json` if there is one (Discord reads only that then), or
 * the loose fields Discord also takes (`content`, `username`, `avatar_url`, `thread_name`,
 * `flags`). Null if `payload_json` isn't JSON. Ids written as long JSON numbers keep their
 * digits (`parseJsonBody`), as in a JSON body.
 */
export function webhookBodyFromForm(form: MultipartForm): unknown {
  const payload = form.fields.get('payload_json');
  if (payload !== undefined) {
    try {
      return parseJsonBody(payload);
    } catch {
      return null;
    }
  }
  const body: Record<string, unknown> = {};
  for (const name of ['content', 'username', 'avatar_url', 'thread_name']) {
    const value = form.fields.get(name);
    if (value !== undefined) body[name] = value;
  }
  const flags = form.fields.get('flags');
  if (flags !== undefined && /^\d{1,10}$/.test(flags)) body['flags'] = Number(flags);
  return body;
}
