/**
 * Where someone lands after opening an email link that goes through the API.
 *
 * The verify-email link (Better Auth, `sendOnSignUp`) carries `callbackURL=/` when whoever
 * signed up didn't say otherwise. That path is relative, and the browser resolves it
 * against the API: the user ended up at `https://api.klang.gg/`, a JSON 404, instead of in
 * the app. A relative callback (or none) becomes the same path on the web; a bare `/`,
 * the messages screen. An absolute callback is left as is: Better Auth already checks it
 * against its trusted origins.
 */
export function withWebCallback(url: string, webOrigin: string): string {
  const link = new URL(url);
  const callback = link.searchParams.get('callbackURL');
  if (
    callback === null ||
    callback === '' ||
    (callback.startsWith('/') && !callback.startsWith('//'))
  ) {
    const path = callback === null || callback === '' || callback === '/' ? '/messages' : callback;
    link.searchParams.set('callbackURL', new URL(path, webOrigin).toString());
  }
  return link.toString();
}
