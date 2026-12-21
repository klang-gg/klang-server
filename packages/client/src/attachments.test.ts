import { ErrorCode } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { ApiRequestError } from './api.js';
import {
  altTextOf,
  attachmentProblem,
  fitMediaBox,
  isAudio,
  isImage,
  isVideo,
  pendingAttachment,
  uploadHeaders,
  type UploadTicket,
} from './attachments.js';

describe('altTextOf', () => {
  it('the alt text a bot or a webhook gave (0.0.28), or the file name without one', () => {
    expect(altTextOf({ filename: 'red.png', description: 'A red square' })).toBe('A red square');
    expect(altTextOf({ filename: 'red.png', description: '  ' })).toBe('red.png');
    expect(altTextOf({ filename: 'red.png', description: null })).toBe('red.png');
    expect(altTextOf({ filename: 'red.png' })).toBe('red.png');
  });
});

describe('the kind of an attachment', () => {
  it('by its type', () => {
    expect(isImage({ contentType: 'image/webp' })).toBe(true);
    expect(isVideo({ contentType: 'video/mp4' })).toBe(true);
    expect(isAudio({ contentType: 'audio/ogg' })).toBe(true);
    expect(isImage({ contentType: 'application/octet-stream' })).toBe(false);
  });
});

describe('fitMediaBox', () => {
  it('never bigger than the original, and inside the caps with its proportions', () => {
    expect(fitMediaBox({ width: 200, height: 100 }, 448, 320)).toEqual({ width: 200, height: 100 });
    expect(fitMediaBox({ width: 4000, height: 2000 }, 448, 320)).toEqual({
      width: 448,
      height: 224,
    });
    // Tall: the height is what caps it.
    expect(fitMediaBox({ width: 1000, height: 4000 }, 448, 320)).toEqual({
      width: 80,
      height: 320,
    });
  });

  it('without dimensions (old attachments), no box', () => {
    expect(fitMediaBox({ width: null, height: 100 }, 448, 320)).toBeNull();
    expect(fitMediaBox({ width: 0, height: 0 }, 448, 320)).toBeNull();
  });
});

const TICKET: UploadTicket = {
  id: '1',
  uploadUrl: 'https://r2.example/put',
  contentType: 'application/octet-stream',
  contentDisposition: 'attachment; filename="a.zip"',
  url: 'https://cdn.example/a',
  maxBytes: 1000,
};

describe('the upload’s steps', () => {
  it('repeats exactly what the server signed', () => {
    expect(uploadHeaders(TICKET)).toEqual({
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="a.zip"',
    });
    expect(
      uploadHeaders({ ...TICKET, contentType: 'image/png', contentDisposition: null }),
    ).toEqual({ 'content-type': 'image/png' });
  });

  it('the pending attachment has the server’s type and the file’s size', () => {
    expect(
      pendingAttachment(TICKET, {
        filename: 'a.zip',
        contentType: 'application/zip',
        sizeBytes: 9,
      }),
    ).toEqual({
      id: '1',
      filename: 'a.zip',
      contentType: 'application/octet-stream',
      sizeBytes: 9,
      url: 'https://cdn.example/a',
      width: null,
      height: null,
    });
  });
});

describe('attachmentProblem (the web’s rules for an upload that didn’t go through)', () => {
  const limit = (details: unknown) =>
    new ApiRequestError({ code: ErrorCode.PLAN_LIMIT_REACHED, message: 'x', details }, 413);

  it('a plan’s limit, with its number', () => {
    expect(attachmentProblem(limit({ maxUploadBytes: 25 }), true)).toEqual({
      kind: 'size',
      bytes: 25,
      here: false,
      upgradable: true,
    });
    expect(attachmentProblem(limit({ maxStorageBytes: 2 }), true)).toMatchObject({
      kind: 'storage',
      bytes: 2,
    });
  });

  it('where no plans are sold (self-hosted), the install’s limit, without plans to offer', () => {
    expect(attachmentProblem(limit({ maxUploadBytes: 25 }), false)).toEqual({
      kind: 'size',
      bytes: 25,
      here: true,
      upgradable: false,
    });
  });

  it('anything else says its own text', () => {
    expect(attachmentProblem(limit({}), true)).toEqual({
      kind: 'message',
      text: 'x',
      upgradable: true,
    });
    expect(attachmentProblem(new Error('offline'), true)).toEqual({
      kind: 'message',
      text: 'offline',
      upgradable: false,
    });
    expect(attachmentProblem('?', true)).toEqual({ kind: 'failed' });
  });
});
