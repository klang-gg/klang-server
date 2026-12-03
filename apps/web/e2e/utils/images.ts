import type { Page } from '@playwright/test';

/** A 1×1 GIF. It's enough for the API to know it's animated: a GIF always counts. */
export const GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

/**
 * A PNG landscape of the requested size, painted in the browser: a gradient sky, a sun
 * and three layers of hills. It looks like what people upload as a banner, and with a
 * light sky on top it's the worst case for reading a white name over it.
 */
export async function landscape(
  page: Page,
  width: number,
  height: number,
  sky: readonly [string, string, string] = ['#f6d7b0', '#e9a0a0', '#6b5b95'],
): Promise<Buffer> {
  const dataUrl = await page.evaluate(
    ({ w, h, colors }) => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const g = canvas.getContext('2d');
      if (!g) throw new Error('No 2D canvas.');

      const gradient = g.createLinearGradient(0, 0, 0, h);
      gradient.addColorStop(0, colors[0]);
      gradient.addColorStop(0.55, colors[1]);
      gradient.addColorStop(1, colors[2]);
      g.fillStyle = gradient;
      g.fillRect(0, 0, w, h);

      g.fillStyle = 'rgb(255 247 225 / 0.9)';
      g.beginPath();
      g.arc(w * 0.7, h * 0.48, h * 0.13, 0, Math.PI * 2);
      g.fill();

      const layer = (
        color: string,
        base: number,
        amplitude: number,
        waves: number,
        phase: number,
      ) => {
        g.fillStyle = color;
        g.beginPath();
        g.moveTo(0, h);
        for (let x = 0; x <= w; x += w / 80) {
          const t = (x / w) * Math.PI * waves + phase;
          g.lineTo(x, h * base - (Math.sin(t) + 0.4 * Math.sin(t * 2.3 + phase)) * h * amplitude);
        }
        g.lineTo(w, h);
        g.closePath();
        g.fill();
      };
      layer('#8a6fa8', 0.64, 0.09, 3, 0.4);
      layer('#5b4a7e', 0.76, 0.08, 4, 1.3);
      layer('#2f2647', 0.88, 0.06, 5, 2.1);

      return canvas.toDataURL('image/png');
    },
    { w: width, h: height, colors: sky },
  );
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
}
