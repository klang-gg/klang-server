/**
 * The effect when a purchase arrives (docs/08, purchase celebration; when it shows, in
 * lib/celebration.ts). One for the whole app, on top of everything:
 *
 * - **A plan, a server's tier or a redeemed code**: confetti in the accent that comes in from
 *   outside the screen through both top corners, flies towards the centre and falls
 *   fluttering. About three seconds, without covering anything or taking your mouse.
 * - **The Overture Pass**: the landing's 3D badge (@klang/ui/pass-3d) drops hanging from its
 *   lanyard, with your number, over the darkened app, and the same confetti when it arrives.
 *   It's a dialog (on top of Settings, which is where it's bought): the badge can be grabbed
 *   and thrown like on the landing, and it's closed with "Continue" or Escape (not with a
 *   click outside: throwing the badge is a click too).
 *
 * Both play the "purchased" sound (lib/sounds.ts). With "reduce motion" nothing moves: instead
 * of the confetti, a flash that fades, and the pass is the still image.
 */
import { formatOvertureNumber } from '@klang/shared';
import { Button, Dialog, FullScreenDialog, DialogTitle, cn } from '@klang/ui';
import type { PassNumber } from '@klang/ui/pass-3d/number';
import type { Pass3d } from '@klang/ui/pass-3d/scene';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { endCelebration, useCelebration } from '../lib/celebration.js';
import { useMyOverture } from '../lib/overture.js';
import { playCelebration } from '../lib/sounds.js';

const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function Celebration() {
  const active = useCelebration((s) => s.active);
  const run = useCelebration((s) => s.count);
  if (active === null) return null;
  return active === 'pass' ? (
    <PassEffect key={run} />
  ) : (
    <Confetti key={run} onFinish={endCelebration} />
  );
}

// --- The confetti -----------------------------------------------------------------------

const DURATION_MS = 3_000;
/** How long it takes for everything to come out: not all at once, in a stream. */
const LAUNCH_MS = 320;
const PER_SIDE = 75;
/** How much the air slows it down on each 60 fps step: paper doesn't fly, it glides. */
const AIR = 0.94;
/**
 * When falling it slows down even more: with gravity, it stays at about 170 px/s, which is how
 * long a real piece of paper takes to cross half a screen fluttering.
 */
const AIR_WHEN_FALLING = 0.93;

interface ConfettiPiece {
  /** When it comes out, in ms from the start. */
  readonly bornAt: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  readonly spin: number;
  /** The paper flips over: it narrows and widens. */
  flip: number;
  readonly flipSpeed: number;
  /** The side-to-side sway when falling. */
  readonly phase: number;
  readonly width: number;
  readonly height: number;
  readonly color: string;
}

function accentColors(): string[] {
  const style = getComputedStyle(document.documentElement);
  const read = (variable: string, fallback: string) =>
    style.getPropertyValue(variable).trim() || fallback;
  return [
    read('--accent', '#7c5cff'),
    read('--accent-hover', '#9277ff'),
    read('--accent-text', '#a99bff'),
    '#ffffff',
  ];
}

const between = (a: number, b: number): number => a + Math.random() * (b - a);

/** The two streams, one from each top corner, from outside towards the centre. */
function launch(width: number, height: number, colors: readonly string[]): ConfettiPiece[] {
  const size = Math.min(1.25, Math.max(0.8, Math.min(width, height) / 800));
  // With the air, a piece travels about 16 times its launch speed: the fastest ones reach the
  // centre, the others stay along the way.
  const reach = (width / 2) * (1 - AIR);
  return Array.from({ length: PER_SIDE * 2 }, (_, i) => {
    const left = i % 2 === 0;
    // Inwards, between somewhat upwards (it makes an arc) and somewhat downwards.
    const angle = (between(-30, 22) * Math.PI) / 180;
    const force = between(0.4, 1.05) * reach;
    return {
      bornAt: between(0, LAUNCH_MS),
      x: left ? -12 : width + 12,
      y: between(-0.04, 0.16) * height,
      vx: Math.cos(angle) * force * (left ? 1 : -1),
      vy: Math.sin(angle) * force,
      angle: between(0, Math.PI),
      spin: between(-0.12, 0.12),
      flip: between(0, Math.PI),
      flipSpeed: between(0.08, 0.2),
      phase: between(0, Math.PI * 2),
      width: between(6, 10) * size,
      height: between(3, 5) * size,
      color: colors[i % colors.length] ?? '#ffffff',
    };
  });
}

/** The confetti: a canvas on top of everything, without events. */
function Confetti({ onFinish, delay = 0 }: { onFinish?: () => void; delay?: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Animating a canvas is a real effect (outside React), with its cleanup.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    if (onFinish) playCelebration();

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = window.innerWidth;
    const height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.scale(dpr, dpr);

    const colors = accentColors();
    const still = reducedMotion();
    const pieces = still ? [] : launch(width, height, colors);
    const gravity = 0.2 * Math.min(1.25, Math.max(0.8, height / 800));
    const duration = still ? 900 : DURATION_MS;

    let start: number | null = null;
    let previous: number | null = null;
    let frame = 0;
    const paint = (now: number): void => {
      start ??= now + delay;
      const t = now - start;
      // 60 fps steps even if the screen runs at 120 or skips some.
      const steps = previous === null ? 1 : Math.min(4, (now - previous) / (1000 / 60));
      previous = now;
      ctx.clearRect(0, 0, width, height);
      if (t < 0) {
        frame = requestAnimationFrame(paint);
        return;
      }

      if (still) {
        // Without motion: a flash in the centre that appears and fades.
        const radius = 260;
        const glow = ctx.createRadialGradient(
          width / 2,
          height * 0.42,
          0,
          width / 2,
          height * 0.42,
          radius,
        );
        glow.addColorStop(0, colors[2] ?? '#a99bff');
        glow.addColorStop(1, 'transparent');
        ctx.globalAlpha = Math.sin(Math.PI * Math.min(1, t / duration)) * 0.45;
        ctx.fillStyle = glow;
        ctx.fillRect(0, 0, width, height);
      }

      const fade = Math.min(1, Math.max(0, (t - duration * 0.7) / (duration * 0.3)));
      ctx.globalAlpha = 1 - fade;
      for (const p of pieces) {
        if (t < p.bornAt) continue;
        for (let step = 0; step < steps; step++) {
          p.vx *= AIR;
          p.vy = p.vy * AIR_WHEN_FALLING + gravity;
          p.x += p.vx + Math.sin(t / 260 + p.phase) * 0.9;
          p.y += p.vy;
          p.angle += p.spin;
          p.flip += p.flipSpeed;
        }
        if (p.y > height + 20) continue;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.angle);
        ctx.scale(1, Math.cos(p.flip));
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.width / 2, -p.height / 2, p.width, p.height);
        ctx.restore();
      }
      ctx.globalAlpha = 1;

      if (t < duration) {
        frame = requestAnimationFrame(paint);
        return;
      }
      ctx.clearRect(0, 0, width, height);
      onFinish?.();
    };
    frame = requestAnimationFrame(paint);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [onFinish, delay]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-celebration="confetti"
      className="pointer-events-none fixed inset-0 z-[210] size-full"
    />
  );
}

// --- The pass ---------------------------------------------------------------------------

const touchOnly = (): boolean =>
  window.matchMedia('(pointer: coarse)').matches &&
  !window.matchMedia('(any-pointer: fine)').matches;

function PassEffect() {
  const { t } = useTranslation(['subscription', 'common']);
  const { data } = useMyOverture();
  const number = data?.pass?.number ?? null;
  // With state and not with `useRef`: the dialog's portal doesn't render its content on the
  // first render, and the badge mounts when both boxes really exist.
  const [zone, setZone] = useState<HTMLDivElement | null>(null);
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const badge = useRef<Pass3d | null>(null);
  /** The still image: with "reduce motion" or if the badge can't be. */
  const [image, setImage] = useState(reducedMotion);
  const [leaving, setLeaving] = useState(false);
  const badgeNumber: PassNumber = number === null ? null : { kind: 'own', number };
  const lastNumber = useRef(badgeNumber);
  lastNumber.current = badgeNumber;

  const close = (): void => {
    if (leaving) return;
    setLeaving(true);
    window.setTimeout(endCelebration, 200);
  };

  // The badge lives outside React (a three.js canvas): mounting it is a real effect.
  useEffect(() => {
    playCelebration();
  }, []);

  useEffect(() => {
    if (reducedMotion() || !zone || !box) return;
    const currentZone = zone;
    const currentBox = box;
    let alive = true;
    void import('@klang/ui/pass-3d/scene')
      .then(({ mountPass3d: mount }) =>
        mount({
          zone: currentZone,
          box: currentBox,
          mode: touchOnly() ? 'simple' : 'physics',
          fixedMode: false,
          number: lastNumber.current,
          fromTop: true,
          onFail: () => {
            setImage(true);
          },
          onReady: () => undefined,
        }),
      )
      .then((pass) => {
        if (!alive) {
          pass?.destroy();
          return;
        }
        badge.current = pass;
        if (!pass) setImage(true);
      })
      .catch(() => {
        if (alive) setImage(true);
      });
    return () => {
      alive = false;
      badge.current?.destroy();
      badge.current = null;
    };
  }, [zone, box]);

  // The number arrives with `GET /api/v1/overture/me`, sometimes after the badge has mounted.
  useEffect(() => {
    badge.current?.setNumber(number === null ? null : { kind: 'own', number });
  }, [number]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <FullScreenDialog
        className={cn(
          'bg-black/70 transition-opacity duration-200 ease-out',
          leaving ? 'opacity-0' : 'animate-[fade-in_240ms_var(--ease-out)]',
        )}
      >
        {/* The badge's zone: it listens to the mouse and only grabs it if you press on it. */}
        <div ref={setZone} className="absolute inset-0">
          <div className="flex h-full flex-col items-center justify-center gap-6 px-4 pt-6">
            <div
              ref={setBox}
              className="relative grid w-[min(240px,calc((100dvh-240px)/1.92))] [aspect-ratio:300/575] items-end justify-items-center"
            >
              {image ? (
                <img src="/overture/pass.webp" alt="" width={320} height={320} className="w-full" />
              ) : null}
            </div>
            <div className="flex flex-col items-center gap-2 text-center">
              <DialogTitle className="text-2xl font-semibold text-white text-balance">
                {number === null
                  ? 'Overture Pass'
                  : t('overture.mine.title', { number: formatOvertureNumber(number) })}
              </DialogTitle>
              <p className="text-base text-white/75 text-pretty">{t('overture.mine.text')}</p>
              <Button className="mt-3" onClick={close}>
                {t('common:actions.continue')}
              </Button>
            </div>
          </div>
        </div>
        <Confetti delay={450} />
      </FullScreenDialog>
    </Dialog>
  );
}
