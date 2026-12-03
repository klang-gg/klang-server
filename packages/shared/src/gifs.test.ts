import { describe, expect, it } from 'vitest';

import { gifFromMessage, gifMessageContent } from './gifs.js';

describe('gifFromMessage', () => {
  it('recognises a KLIPY GIF with its size', () => {
    const content = gifMessageContent({
      url: 'https://static.klipy.com/ii/abc/perro.gif',
      width: 480,
      height: 270,
    });
    expect(content).toBe('https://static.klipy.com/ii/abc/perro.gif#480x270');
    expect(gifFromMessage(content)).toEqual({
      url: 'https://static.klipy.com/ii/abc/perro.gif',
      width: 480,
      height: 270,
      video: false,
    });
  });

  it('an MP4 clip is marked as video', () => {
    expect(gifFromMessage('https://static.klipy.com/ii/abc/perro.mp4#378x266')).toEqual({
      url: 'https://static.klipy.com/ii/abc/perro.mp4',
      width: 378,
      height: 266,
      video: true,
    });
  });

  it('without a size it is still a GIF, just without reserved space', () => {
    expect(gifFromMessage('https://static.klipy.com/a.gif')).toEqual({
      url: 'https://static.klipy.com/a.gif',
      width: null,
      height: null,
      video: false,
    });
  });

  it('a URL from another site is not painted as an image (it would be a tracking pixel)', () => {
    expect(gifFromMessage('https://espia.example/pixel.gif')).toBeNull();
    expect(gifFromMessage('https://klipy.com.espia.example/a.gif')).toBeNull();
    expect(gifFromMessage('http://static.klipy.com/a.gif')).toBeNull();
  });

  it('with text around it is a normal message', () => {
    expect(gifFromMessage('mira https://static.klipy.com/a.gif')).toBeNull();
    expect(gifFromMessage('hola')).toBeNull();
  });
});
