import { describe, expect, it } from 'vitest';

import {
  CAMERA_RULES,
  QualityWitness,
  summarizeWindow,
  type ReceiveSample,
} from './screen-witness.js';

/**
 * Readings every 2 s for 20 s of a constant stream: `bps` bits per second, `fps` frames per
 * second and that size. `peak` puts in one reading a key frame of that size in bytes.
 */
function stream({
  bps,
  fps,
  width,
  height,
  from = 0,
  peak,
}: {
  bps: number;
  fps: number;
  width: number;
  height: number;
  from?: number;
  peak?: { at: number; bytes: number };
}): ReceiveSample[] {
  const samples: ReceiveSample[] = [];
  let extra = 0;
  for (let s = 0; s <= 20; s += 2) {
    if (peak?.at === s) extra += peak.bytes;
    samples.push({
      t: from + s * 1000,
      bytes: (bps / 8) * s + extra,
      frames: fps * s,
      width,
      height,
    });
  }
  return samples;
}

describe('summarizeWindow', () => {
  it('takes the average bitrate and fps, and the size', () => {
    const measurement = summarizeWindow(
      stream({ bps: 3_000_000, fps: 30, width: 1280, height: 720 }),
    );
    expect(measurement).toEqual({
      width: 1280,
      height: 720,
      fps: 30,
      bitrate: 3_000_000,
      seconds: 20,
    });
  });

  it('a huge key frame is spread over the window: it does not take it beyond the limit', () => {
    // 4 Mbps average plus a 500 KB key frame: 4.2 Mbps, within the 5.2.
    const measurement = summarizeWindow(
      stream({
        bps: 4_000_000,
        fps: 30,
        width: 1280,
        height: 720,
        peak: { at: 10, bytes: 500_000 },
      }),
    );
    expect(measurement?.bitrate).toBeCloseTo(4_200_000);
  });

  it('the size is the median: a momentary change does not count', () => {
    const samples = stream({ bps: 3_000_000, fps: 30, width: 1280, height: 720 }).map(
      (m, i): ReceiveSample => (i === 3 ? { ...m, width: 1920, height: 1080 } : m),
    );
    expect(summarizeWindow(samples)).toMatchObject({ width: 1280, height: 720 });
  });

  it('without enough readings, or with the counters going backwards, nothing', () => {
    expect(summarizeWindow([])).toBeNull();
    const [one] = stream({ bps: 1, fps: 1, width: 10, height: 10 });
    expect(summarizeWindow(one ? [one] : [])).toBeNull();
    const before: ReceiveSample = {
      t: 0,
      bytes: 5_000_000,
      frames: 600,
      width: 1280,
      height: 720,
    };
    expect(summarizeWindow([before, { ...before, t: 20_000, bytes: 1_000 }])).toBeNull();
    expect(summarizeWindow([before, { ...before, t: 20_000, frames: 10 }])).toBeNull();
  });
});

describe('Testigo', () => {
  /** What the witness returns when recording a whole stream. */
  function measure(witness: QualityWitness, userId: string, samples: ReceiveSample[]) {
    return samples.map((m) => witness.record(userId, m)).filter((m) => m !== null);
  }

  /** The only average of a 20 s stream. */
  function oneMeasurement(witness: QualityWitness, samples: ReceiveSample[]) {
    const [measurement] = measure(witness, 'ana', samples);
    if (!measurement) throw new Error('No average came out.');
    return measurement;
  }

  it('takes an average every 20 s and starts the next where it ended', () => {
    const witness = new QualityWitness();
    const first = stream({ bps: 3_000_000, fps: 30, width: 1280, height: 720 });
    expect(measure(witness, 'ana', first)).toHaveLength(1);
    // The second window continues with the same counters.
    const second = stream({ bps: 3_000_000, fps: 30, width: 1280, height: 720, from: 20_000 })
      .slice(1)
      .map((m): ReceiveSample => ({
        ...m,
        bytes: m.bytes + 7_500_000,
        frames: m.frames + 600,
      }));
    const measurements = measure(witness, 'ana', second);
    expect(measurements).toHaveLength(1);
    expect(measurements[0]).toMatchObject({ fps: 30, bitrate: 3_000_000, seconds: 20 });
  });

  it('a normal free screen is never reported', () => {
    const witness = new QualityWitness();
    const measurement = oneMeasurement(
      witness,
      stream({ bps: 4_000_000, fps: 30, width: 1280, height: 720 }),
    );
    expect(witness.shouldReport('ana', measurement)).toBe(false);
  });

  it('a legitimate Pro one is reported once; with what the API answers, no longer', () => {
    const witness = new QualityWitness();
    const measurement = oneMeasurement(
      witness,
      stream({ bps: 7_500_000, fps: 60, width: 1920, height: 1080 }),
    );
    expect(witness.shouldReport('ana', measurement)).toBe(true);
    witness.allow('ana', { width: 1920, height: 1080, fps: 60 });
    expect(witness.shouldReport('ana', measurement)).toBe(false);
  });

  it('a modified client keeps being reported even if the API has already answered', () => {
    const witness = new QualityWitness();
    const measurement = oneMeasurement(
      witness,
      stream({ bps: 8_000_000, fps: 60, width: 1920, height: 1080 }),
    );
    witness.allow('ana', { width: 1280, height: 720, fps: 30 });
    expect(witness.shouldReport('ana', measurement)).toBe(true);
  });

  it('if it resubscribes (counters at zero), another window starts', () => {
    const witness = new QualityWitness();
    const samples = stream({ bps: 3_000_000, fps: 30, width: 1280, height: 720 });
    measure(witness, 'ana', samples.slice(0, 5));
    // Counters at zero, at another moment: it doesn't mix with what came before.
    expect(
      witness.record('ana', { t: 9_000, bytes: 0, frames: 0, width: 1280, height: 720 }),
    ).toBeNull();
    const after = stream({ bps: 3_000_000, fps: 30, width: 1280, height: 720, from: 9_000 });
    const measurements = measure(witness, 'ana', after.slice(1));
    expect(measurements).toHaveLength(1);
    expect(measurements[0]).toMatchObject({ bitrate: 3_000_000, seconds: 20 });
  });

  it("olvidar removes what's allowed; soloA, only the others' windows", () => {
    const witness = new QualityWitness();
    witness.allow('ana', { width: 1920, height: 1080, fps: 60 });
    const measurement = { width: 1920, height: 1080, fps: 60, bitrate: 7_000_000, seconds: 20 };
    witness.keepOnly('luis');
    expect(witness.shouldReport('ana', measurement)).toBe(false);
    witness.forget('ana');
    expect(witness.shouldReport('ana', measurement)).toBe(true);
  });
});

describe('Testigo for cameras (DE_CAMARA)', () => {
  function average(witness: QualityWitness, userId: string, samples: ReceiveSample[]) {
    const [measurement] = samples.map((m) => witness.record(userId, m)).filter((m) => m !== null);
    if (!measurement) throw new Error('No average came out.');
    return measurement;
  }

  it('a free-plan camera (720p30, 1.7 Mbps) or a 4:3 webcam are not reported', () => {
    const witness = new QualityWitness(CAMERA_RULES);
    expect(witness.rules.source).toBe('camera');
    const normal = average(
      witness,
      'ana',
      stream({ bps: 1_700_000, fps: 30, width: 1280, height: 720 }),
    );
    expect(witness.shouldReport('ana', normal)).toBe(false);
    const fourThirds = average(
      witness,
      'luis',
      stream({ bps: 1_600_000, fps: 30, width: 1280, height: 960 }),
    );
    expect(witness.shouldReport('luis', fourThirds)).toBe(false);
  });

  it("with the camera's table: 4 Mbps at 720p, which is normal for a screen, is reported", () => {
    const camera = new QualityWitness(CAMERA_RULES);
    const screen = new QualityWitness();
    const samples = stream({ bps: 4_000_000, fps: 30, width: 1280, height: 720 });
    expect(camera.shouldReport('ana', average(camera, 'ana', samples))).toBe(true);
    expect(screen.shouldReport('ana', average(screen, 'ana', samples))).toBe(false);
  });

  it('measures several cameras at once; soloA with those arriving releases the others', () => {
    const witness = new QualityWitness(CAMERA_RULES);
    const forced = stream({ bps: 6_000_000, fps: 60, width: 1920, height: 1080 });
    const normal = stream({ bps: 1_700_000, fps: 30, width: 1280, height: 720 });
    // Ana and Luis, in the same round of readings.
    const measurements = forced.map((m, i) => {
      const fromLuis = normal[i];
      if (fromLuis) witness.record('luis', fromLuis);
      return witness.record('ana', m);
    });
    const fromAna = measurements.find((m) => m !== null);
    expect(fromAna).toMatchObject({ width: 1920, height: 1080, fps: 60 });
    if (fromAna) expect(witness.shouldReport('ana', fromAna)).toBe(true);
    // Luis turns off the camera (it stops arriving): his window is released. If he came back
    // later, another window starts and it doesn't mix with what came before.
    const comesBack: ReceiveSample = {
      t: 40_000,
      bytes: 9_000_000,
      frames: 1_200,
      width: 1280,
      height: 720,
    };
    witness.keepOnly(new Set(['ana']));
    expect(witness.record('luis', comesBack)).toBeNull();
    // Without releasing it, that reading would have closed a 20 s window.
    const unreleased = new QualityWitness(CAMERA_RULES);
    normal.forEach((m) => unreleased.record('luis', m));
    expect(unreleased.record('luis', comesBack)).not.toBeNull();
  });
});
