/**
 * Searching GIFs and the saved GIFs: the logic lives in @klang/client/gifs, shared with the
 * phone (docs/19, M1-S). Imported from here, the API's adapter is already in place.
 */
import './api.js';

export {
  FAVORITE_GIFS_KEY,
  GIF_SEARCH_DEBOUNCE_MS,
  gifFavoritesFull,
  gifsUnavailable,
  onGifFavorited,
  onGifUnfavorited,
  toFavoriteGif,
  useFavoriteGifs,
  useGifs,
  useToggleFavoriteGif,
  type GifToSend,
} from '@klang/client/gifs';
