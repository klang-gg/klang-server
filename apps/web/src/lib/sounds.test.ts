import { describe, expect, it } from 'vitest';

import {
  MESSAGE_SOUND_GAP_MS,
  createSoundEngine,
  type SoundGroup,
  type SoundOutput,
} from './sounds.js';
import type { SoundName } from './synthesis.js';

/** What a test output records of each play: the sound, its options and whether it was stopped. */
type Played = { name: SoundName; stopped: boolean } & Parameters<SoundOutput['play']>[1];

/** The expected play, typed so that renaming the options' fields reaches these literals too. */
const played = (expected: Played) => expected;

/** An output that records what's played and what's stopped, instead of sounding. */
function testOutput() {
  const plays: Played[] = [];
  const output: SoundOutput = {
    play(name, options) {
      const play: Played = { name, ...options, stopped: false };
      plays.push(play);
      return {
        stop() {
          play.stopped = true;
        },
      };
    },
  };
  return { output, plays };
}

function testEngine(disabled: SoundGroup[] = [], volume = 1) {
  const { output, plays } = testOutput();
  const engine = createSoundEngine({
    output: () => output,
    isEnabled: (group) => !disabled.includes(group),
    volume: () => volume,
  });
  return { engine, plays };
}

describe('the sound engine', () => {
  it('each sound plays with its group on, and is silent with it off', () => {
    const { engine, plays } = testEngine(['screen']);
    engine.playSound('join');
    engine.playSound('share');
    engine.playSound('stopSharing');
    expect(plays.map((p) => p.name)).toEqual(['join']);
  });

  it('starting and stopping sharing play with the screen group', () => {
    const { engine, plays } = testEngine(['voice']);
    engine.playSound('share');
    engine.playSound('stopSharing');
    engine.playSound('mute');
    expect(plays.map((p) => p.name)).toEqual(['share', 'stopSharing']);
  });

  it('with the output volume at zero nothing plays', () => {
    const { engine, plays } = testEngine([], 0);
    engine.playSound('join');
    engine.startTone('incoming');
    expect(plays).toHaveLength(0);
  });

  it('the output volume reaches what is played', () => {
    const { engine, plays } = testEngine([], 0.4);
    engine.playSound('leave');
    expect(plays[0]?.volume).toBe(0.4);
  });

  it('a tone loops until stopped, and stopping it turns it off', () => {
    const { engine, plays } = testEngine();
    engine.startTone('incoming');
    expect(plays).toEqual([
      played({ name: 'incomingTone', loop: true, volume: 1, stopped: false }),
    ]);
    expect(engine.currentTone()).toBe('incoming');
    engine.stopTone();
    expect(plays[0]?.stopped).toBe(true);
    expect(engine.currentTone()).toBeNull();
  });

  it('the same tone twice does not overlap; another tone replaces the one sounding', () => {
    const { engine, plays } = testEngine();
    engine.startTone('outgoing');
    engine.startTone('outgoing');
    expect(plays).toHaveLength(1);
    engine.startTone('incoming');
    expect(plays.map((p) => [p.name, p.stopped])).toEqual([
      ['outgoingTone', true],
      ['incomingTone', false],
    ]);
  });

  it('with the tones off it does not sound, but stopping it still works', () => {
    const { engine, plays } = testEngine(['calls']);
    engine.startTone('incoming');
    expect(plays).toHaveLength(0);
    expect(engine.currentTone()).toBe('incoming');
    engine.stopTone();
    expect(engine.currentTone()).toBeNull();
  });

  it('celebrating a purchase sounds even with the groups off, and is silent with the volume at zero', () => {
    const { engine, plays } = testEngine(['voice', 'screen', 'calls']);
    engine.celebrate();
    expect(plays).toEqual([played({ name: 'purchased', loop: false, volume: 1, stopped: false })]);

    const silent = testEngine([], 0);
    silent.engine.celebrate();
    expect(silent.plays).toHaveLength(0);
  });

  it('previewing a tone is one round, without looping', () => {
    const { engine, plays } = testEngine();
    engine.previewTone('incoming');
    expect(plays).toEqual([
      played({ name: 'incomingTone', loop: false, volume: 1, stopped: false }),
    ]);
    expect(engine.currentTone()).toBeNull();
  });

  it('push to talk goes with the voice sounds, and is silent with them off', () => {
    const { engine, plays } = testEngine(['voice']);
    engine.playSound('talk');
    engine.playSound('stopTalking');
    expect(plays).toHaveLength(0);
  });

  it('pressing very fast, each key sound turns off the previous one instead of piling up', () => {
    const { engine, plays } = testEngine();
    engine.playSound('talk');
    engine.playSound('stopTalking');
    engine.playSound('talk');
    expect(plays.map((p) => [p.name, p.stopped])).toEqual([
      ['talk', true],
      ['stopTalking', true],
      ['talk', false],
    ]);
    // The others don't cut each other nor cut the key ones.
    engine.playSound('join');
    expect(plays.map((p) => p.stopped)).toEqual([true, true, false, false]);
  });

  it('without Web Audio nothing breaks', () => {
    const engine = createSoundEngine({
      output: () => null,
      isEnabled: () => true,
      volume: () => 1,
    });
    expect(() => {
      engine.playSound('join');
      engine.startTone('incoming');
      engine.stopTone();
    }).not.toThrow();
  });

  it('a message plays its sound, even with the voice groups off', () => {
    const { engine, plays } = testEngine(['voice', 'screen', 'calls']);
    engine.playMessageSound();
    expect(plays).toEqual([played({ name: 'message', loop: false, volume: 1, stopped: false })]);
  });

  it('a burst of ten messages in one second sounds once; after the calm, again', () => {
    let clock = 1_000_000;
    const { output, plays } = testOutput();
    const engine = createSoundEngine({
      output: () => output,
      isEnabled: () => true,
      volume: () => 1,
      now: () => clock,
    });
    for (let i = 0; i < 10; i++) {
      engine.playMessageSound();
      clock += 100;
    }
    expect(plays).toHaveLength(1);
    // Still within the gap since the first: nothing.
    clock = 1_000_000 + MESSAGE_SOUND_GAP_MS - 1;
    engine.playMessageSound();
    expect(plays).toHaveLength(1);
    clock = 1_000_000 + MESSAGE_SOUND_GAP_MS;
    engine.playMessageSound();
    expect(plays).toHaveLength(2);
  });

  it('a message with the volume at zero does not sound', () => {
    const { engine, plays } = testEngine([], 0);
    engine.playMessageSound();
    expect(plays).toHaveLength(0);
  });
});
