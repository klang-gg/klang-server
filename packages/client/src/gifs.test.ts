import { GatewayEvent } from '@klang/protocol';
import { ErrorCode, gifMessageContent, type FavoriteGif, type Gif } from '@klang/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { ApiRequestError } from './api.js';
import {
  FAVORITE_GIFS_KEY,
  gifFavoritesFull,
  gifsPath,
  gifsUnavailable,
  onGifFavorited,
  onGifFavoritesEvent,
  onGifFavoritesReady,
  onGifUnfavorited,
  toFavoriteGif,
  withFavoriteBack,
} from './gifs.js';

const CDN = 'https://static.klipy.com/ii';

function gif(id: string, overrides: Partial<Gif> = {}): Gif {
  return {
    id,
    title: `GIF ${id}`,
    url: `${CDN}/${id}/md.mp4`,
    preview: `${CDN}/${id}/sm.mp4`,
    poster: `${CDN}/${id}/sm.jpg`,
    width: 480,
    height: 270,
    ...overrides,
  };
}

function saved(id: string, createdAt: string): FavoriteGif {
  return toFavoriteGif(gif(id), new Date(createdAt));
}

function withSaved(list: FavoriteGif[] | undefined): QueryClient {
  const queryClient = new QueryClient();
  if (list !== undefined) queryClient.setQueryData(FAVORITE_GIFS_KEY, list);
  return queryClient;
}

const listOf = (queryClient: QueryClient) =>
  queryClient.getQueryData<FavoriteGif[]>(FAVORITE_GIFS_KEY)?.map((g) => g.id);

describe('searching GIFs', () => {
  it("asks for what's trending without a search, and for the search with one", () => {
    expect(gifsPath('', 1)).toBe('/api/v1/gifs?page=1');
    expect(gifsPath('happy cat', 3)).toBe('/api/v1/gifs?page=3&q=happy+cat');
    expect(gifsPath('¿qué?', 1)).toBe('/api/v1/gifs?page=1&q=%C2%BFqu%C3%A9%3F');
  });

  it('tells "not available now" apart from any other failure', () => {
    expect(gifsUnavailable(new ApiRequestError({ code: 0, message: 'x' }, 503))).toBe(true);
    expect(gifsUnavailable(new ApiRequestError({ code: 0, message: 'x' }, 500))).toBe(false);
    expect(gifsUnavailable(new Error('offline'))).toBe(false);
    expect(gifsUnavailable(null)).toBe(false);
  });

  it('a GIF goes out as its clip with its size, the same from any picker', () => {
    expect(gifMessageContent(gif('7'))).toBe(`${CDN}/7/md.mp4#480x270`);
  });
});

describe('saved GIFs', () => {
  it('keeps just what paints and sends it, with the title cut to 200', () => {
    const from = gif('1', { title: 'a'.repeat(300) });
    const favorite = toFavoriteGif(from, new Date('2026-12-07T10:00:00Z'));
    expect(favorite).toEqual({
      id: '1',
      title: 'a'.repeat(200),
      url: from.url,
      preview: from.preview,
      poster: from.poster,
      width: 480,
      height: 270,
      createdAt: '2026-12-07T10:00:00.000Z',
    });
  });

  it('a new one goes on top, without repeating it', () => {
    const queryClient = withSaved([saved('1', '2026-12-02'), saved('2', '2026-12-01')]);
    onGifFavorited(queryClient, saved('2', '2026-12-07'));
    expect(listOf(queryClient)).toEqual(['2', '1']);
    onGifFavorited(queryClient, saved('3', '2026-12-07'));
    expect(listOf(queryClient)).toEqual(['3', '2', '1']);
  });

  it("while the list hasn't been asked for, nothing is made up", () => {
    const queryClient = withSaved(undefined);
    onGifFavorited(queryClient, saved('1', '2026-12-07'));
    onGifUnfavorited(queryClient, '1');
    expect(listOf(queryClient)).toBeUndefined();
  });

  it('a removed one goes; one the API kept goes back to the place of its date', () => {
    const queryClient = withSaved([
      saved('3', '2026-12-03'),
      saved('2', '2026-12-02'),
      saved('1', '2026-12-01'),
    ]);
    onGifUnfavorited(queryClient, '2');
    expect(listOf(queryClient)).toEqual(['3', '1']);
    const list = queryClient.getQueryData<FavoriteGif[]>(FAVORITE_GIFS_KEY) ?? [];
    expect(withFavoriteBack(list, saved('2', '2026-12-02')).map((g) => g.id)).toEqual([
      '3',
      '2',
      '1',
    ]);
  });

  it('says when there are already 500', () => {
    const full = new ApiRequestError({ code: ErrorCode.GIF_FAVORITES_FULL, message: 'x' }, 400);
    expect(gifFavoritesFull(full)).toBe(true);
    expect(gifFavoritesFull(new ApiRequestError({ code: 0, message: 'x' }, 400))).toBe(false);
  });
});

describe("the saved GIFs' gateway events", () => {
  it('what another session saves or removes is in the list at once', () => {
    const queryClient = withSaved([saved('1', '2026-12-01')]);
    onGifFavoritesEvent(GatewayEvent.GIF_FAVORITE_ADD, saved('2', '2026-12-07'), queryClient);
    expect(listOf(queryClient)).toEqual(['2', '1']);
    onGifFavoritesEvent(GatewayEvent.GIF_FAVORITE_REMOVE, { id: '1' }, queryClient);
    expect(listOf(queryClient)).toEqual(['2']);
    onGifFavoritesEvent(GatewayEvent.MESSAGE_CREATE, saved('9', '2026-12-07'), queryClient);
    expect(listOf(queryClient)).toEqual(['2']);
  });

  it('after a READY the list is stale, and asked for again when the picker opens', () => {
    const queryClient = withSaved([saved('1', '2026-12-01')]);
    onGifFavoritesReady(queryClient);
    expect(queryClient.getQueryState(FAVORITE_GIFS_KEY)?.isInvalidated).toBe(true);
  });
});
