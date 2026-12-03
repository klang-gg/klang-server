import { describe, expect, it } from 'vitest';

import { boundaryOf, readMultipart } from './multipart.js';
import { webhookBodyFromForm, type MultipartForm } from './webhook-form.js';

/** A body the way `FormData` (undici, a browser, Discord libraries) writes it, read back. */
async function read(form: FormData): Promise<MultipartForm> {
  const request = new Request('http://localhost/', { method: 'POST', body: form });
  const body = Buffer.from(await request.arrayBuffer());
  const boundary = boundaryOf(request.headers.get('content-type') ?? '');
  if (boundary === null) throw new Error('no boundary');
  const fields = new Map<string, string>();
  let files = 0;
  await readMultipart([body], boundary, {
    field: (name, value) => {
      fields.set(name, value);
    },
    file: () => {
      files++;
      return Promise.resolve({ write: () => Promise.resolve(), end: () => Promise.resolve() });
    },
  });
  return { fields, files };
}

describe('the webhook form (multipart/form-data)', () => {
  it('reads payload_json, the way Discord libraries send it', async () => {
    const form = new FormData();
    form.set('payload_json', JSON.stringify({ content: 'héllo 👋', embeds: [{ title: 'x' }] }));
    const parsed = await read(form);
    expect(parsed.files).toBe(0);
    expect(webhookBodyFromForm(parsed)).toEqual({
      content: 'héllo 👋',
      embeds: [{ title: 'x' }],
    });
  });

  it('keeps the digits of a long id written as a JSON number', async () => {
    const form = new FormData();
    form.set('payload_json', '{"message_reference":{"message_id":1446500000000000123}}');
    expect(webhookBodyFromForm(await read(form))).toEqual({
      message_reference: { message_id: '1446500000000000123' },
    });
  });

  it('reads the loose fields when there is no payload_json', async () => {
    const form = new FormData();
    form.set('content', 'line 1\r\nline 2');
    form.set('username', 'CI');
    form.set('flags', '4');
    form.set('unknown', 'ignored');
    expect(webhookBodyFromForm(await read(form))).toEqual({
      content: 'line 1\r\nline 2',
      username: 'CI',
      flags: 4,
    });
  });

  it('a file part is a file, not a field', async () => {
    const form = new FormData();
    form.set('payload_json', JSON.stringify({ content: 'with a file' }));
    form.set('files[0]', new Blob([Buffer.from('\r\n--not-a-boundary\r\n')]), 'log.txt');
    const parsed = await read(form);
    expect(parsed.files).toBe(1);
    expect(parsed.fields.has('files[0]')).toBe(false);
    expect(parsed.fields.get('payload_json')).toBe('{"content":"with a file"}');
  });

  it('a payload_json that is not JSON gives null', () => {
    expect(webhookBodyFromForm({ fields: new Map([['payload_json', '{nope']]), files: 0 })).toBe(
      null,
    );
  });
});
