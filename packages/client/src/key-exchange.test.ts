import { afterEach, describe, expect, it } from 'vitest';

import { createIdentity, newSenderKey } from './e2ee.js';
import { startKeyExchange, type KeyExchange } from './key-exchange.js';

const ROOM = 'voice:1:2';

type Bytes = Uint8Array<ArrayBuffer>;

/** One person in the fake room: their exchange and the keys their encryptor received. */
interface Member {
  readonly id: string;
  readonly sending: Bytes;
  /** Every key set, in order: whose, which index and which bytes. */
  readonly sets: { readonly identity: string; readonly index: number; readonly key: Bytes }[];
  /** On each rotation of mine, whether everyone else already had the new key when I started. */
  readonly othersHadMyNewKey: boolean[];
  exchange: KeyExchange;
  connected: boolean;
}

/**
 * A room in memory, like the SFU: messages are delivered a moment later, with the sender's
 * identity, to the whole room or to one person; joining and leaving are announced to the others.
 */
class FakeRoom {
  readonly members = new Map<string, Member>();
  /** Whether a broadcast reaches the others without knowing yet who sent it (see `join`). */
  anonymousBroadcasts = false;

  async join(id: string): Promise<Member> {
    const identity = await createIdentity();
    const sending = newSenderKey();
    const member: Member = {
      id,
      sending,
      sets: [],
      othersHadMyNewKey: [],
      exchange: null as never,
      connected: false,
    };
    member.exchange = startKeyExchange<Bytes>(
      {
        name: () => ROOM,
        isConnected: () => member.connected,
        remoteIdentities: () => [...this.members.keys()].filter((other) => other !== id),
        publish: async (data, topic, to) => {
          await Promise.resolve();
          for (const other of this.members.values()) {
            if (other.id === id || (to !== undefined && other.id !== to)) continue;
            const from = to === undefined && this.anonymousBroadcasts ? undefined : id;
            setTimeout(() => {
              if (other.connected) other.exchange.onData(data, from, topic);
            }, 1);
          }
        },
      },
      {
        me: id,
        identity,
        sending: { index: 0, key: sending },
        keys: {
          material: (key) => Promise.resolve(key),
          set: (identity, key, index) => {
            if (identity === id && index > 0) {
              member.othersHadMyNewKey.push(
                [...this.members.values()]
                  .filter((other) => other.id !== id)
                  .every((other) => sameBytes(keyOf(other, id, index), key)),
              );
            }
            member.sets.push({ identity, index, key });
          },
        },
        onChange: () => undefined,
      },
    );
    for (const other of this.members.values()) other.exchange.onJoin(id);
    this.members.set(id, member);
    member.connected = true;
    member.exchange.onConnected();
    return member;
  }

  leave(id: string): void {
    const member = this.members.get(id);
    if (!member) return;
    member.connected = false;
    member.exchange.stop();
    this.members.delete(id);
    for (const other of this.members.values()) other.exchange.onLeave(id);
  }

  stopAll(): void {
    for (const member of this.members.values()) member.exchange.stop();
  }
}

/** The key `member` holds for `of` at `index`, if any. */
function keyOf(member: Member, of: string, index: number): Bytes | undefined {
  return member.sets.findLast((set) => set.identity === of && set.index === index)?.key;
}

async function until(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition.');
    await new Promise((done) => setTimeout(done, 10));
  }
}

let room: FakeRoom | null = null;
afterEach(() => {
  room?.stopAll();
  room = null;
});

describe('the key exchange', () => {
  it('two people get each other’s sender key, byte for byte', async () => {
    room = new FakeRoom();
    const ana = await room.join('10');
    const luis = await room.join('20');

    await until(() => keyOf(ana, '20', 0) !== undefined && keyOf(luis, '10', 0) !== undefined);
    expect(keyOf(ana, '20', 0)).toEqual(luis.sending);
    expect(keyOf(luis, '10', 0)).toEqual(ana.sending);
    expect(ana.exchange.state()).toEqual({
      keyIndex: 0,
      rotations: 0,
      peersWithKey: 1,
      peersWithoutKey: 0,
    });
  });

  it('works when the newcomer’s hello reaches the others before they know who sent it', async () => {
    room = new FakeRoom();
    room.anonymousBroadcasts = true;
    const ana = await room.join('10');
    const luis = await room.join('20');

    // Luis's `hello` to everyone is lost on Ana; Ana's greeting on his joining carries it.
    await until(() => keyOf(ana, '20', 0) !== undefined && keyOf(luis, '10', 0) !== undefined);
    expect(keyOf(ana, '20', 0)).toEqual(luis.sending);
    expect(keyOf(luis, '10', 0)).toEqual(ana.sending);
  });

  it('when someone leaves, the others rotate and the one who left never gets the new keys', async () => {
    room = new FakeRoom();
    const ana = await room.join('10');
    const luis = await room.join('20');
    const marta = await room.join('30');
    await until(() =>
      [ana, luis, marta].every((member) =>
        [ana, luis, marta].every(
          (other) => other === member || keyOf(member, other.id, 0) !== undefined,
        ),
      ),
    );

    room.leave('30');
    await until(() => ana.exchange.state().keyIndex === 1 && luis.exchange.state().keyIndex === 1);

    // Each one's new key reached the other before it started encrypting with it.
    expect(ana.othersHadMyNewKey).toEqual([true]);
    expect(luis.othersHadMyNewKey).toEqual([true]);
    const anaOwn = ana.sets.findLast((set) => set.identity === '10');
    expect(anaOwn?.index).toBe(1);
    expect(keyOf(luis, '10', 1)).toEqual(anaOwn?.key);
    const luisOwn = luis.sets.findLast((set) => set.identity === '20');
    expect(keyOf(ana, '20', 1)).toEqual(luisOwn?.key);
    expect(keyOf(marta, '10', 1)).toBeUndefined();
    expect(keyOf(marta, '20', 1)).toBeUndefined();
    expect(ana.exchange.state()).toMatchObject({ rotations: 1, peersWithKey: 1 });
  });
});

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  return a?.length === b.length && a.every((byte, i) => byte === b[i]);
}
