/**
 * The key exchange of an end-to-end encrypted call (docs/05, sharing the keys): who already has
 * whose key, who ours is sent to, when it changes and who the interface is told is still without
 * one. Without LiveKit and without the frame encryptor: the web (`room-e2ee.ts`, livekit-client's
 * worker) and the phone (LiveKit's native frame cryptor) hook it to their room and give it their
 * keys, so both speak the same protocol by construction.
 *
 * 1. Before connecting, each app creates the ECDH pair and the sender key (index 0) and sets it
 *    as its own in its encryptor (`FrameKeys.set`).
 * 2. On connecting, `hello` to the whole room. Whoever receives it (or receives any message
 *    with a public key they didn't have) sends me their key, only to me; I do the same.
 * 3. When someone leaves, a new sender key (the next index) for those who stay, and a second
 *    later it starts encrypting with it.
 * 4. If my key doesn't reach someone or I don't have theirs (or decrypting fails), `hello` is
 *    sent to them again, three times at most, and the interface is told (`onChange`).
 *
 * The app passes on the room's events (`onData`, `onConnected`, `onJoin`, `onLeave`,
 * `onEncryptionError`) and calls `stop` when it lets the room go.
 */
import { E2EE_TOPIC, type E2eeMessage } from '@klang/shared';

import {
  pairwiseKey,
  newSenderKey,
  unwrapSenderKey,
  wrapSenderKey,
  writeE2eeMessage,
  readE2eeMessage,
  nextKeyIndex,
  type Identity,
} from './e2ee.js';

/** What comes out of `crypto.getRandomValues`, without `Uint8Array`'s generic type. */
type Bytes = Uint8Array<ArrayBuffer>;

/** A WebCrypto key, as the global `crypto` of where it runs makes them (see e2ee.ts). */
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** How long until encrypting with a new key starts after sending it (docs/05). */
export const ROTATION_MARGIN_MS = 1000;
/** How long the key of someone who just arrived is awaited before saying "Encrypting…". */
export const GRACE_MS = 2000;
/** How often who is still without a key is checked. */
const CHECK_EVERY_MS = 1000;
/** How many times someone's key is requested again, and with how much in between. */
export const ATTEMPTS = 3;
export const BETWEEN_ATTEMPTS_MS = 2000;

/** A sender key of mine and its index in the ring. */
export interface SenderKey {
  readonly index: number;
  readonly key: Bytes;
}

/** The little of the call's room the exchange needs: each app adapts its LiveKit `Room`. */
export interface KeyExchangeRoom {
  /** The room's name (it goes into the pairwise keys): known once connected. */
  name(): string;
  /** Whether the room is connected now: nothing is sent otherwise. */
  isConnected(): boolean;
  /** Who else is in the room now (their identities: user ids). */
  remoteIdentities(): Iterable<string>;
  /** A reliable data message with that topic, to the whole room or only to `to`. */
  publish(data: Bytes, topic: string, to: string | undefined): Promise<void>;
}

/**
 * Where the keys go: the frame encryptor of each platform. `M` is what it takes: the web gives
 * livekit-client HKDF material (`senderKeyMaterial`); the phone gives its native cryptor the raw
 * bytes, and the native side derives the same key (docs/19, voice).
 */
export interface FrameKeys<M> {
  /** A sender key as the encryptor takes it. */
  material(key: Bytes): Promise<M>;
  /** Someone's (or my) sender key at that index; for me, the one I encrypt with from now on. */
  set(identity: string, material: M, index: number): void;
}

/** How the exchange is going, for the debug data of the "Voice connection" panel. */
export interface KeyExchangeState {
  /** The index of the key I'm encrypting with now. */
  readonly keyIndex: number;
  /** How many times I've changed key (when someone left). */
  readonly rotations: number;
  /** Of how many in the room I have the key, and of how many not (or they fail to decrypt). */
  readonly peersWithKey: number;
  readonly peersWithoutKey: number;
}

export interface KeyExchangeOptions<M> {
  /** My id: the identity the API puts in the token. */
  readonly me: string;
  readonly identity: Identity;
  readonly keys: FrameKeys<M>;
  /** The sender key I already encrypt with (set in `keys` before connecting). */
  readonly sending: SenderKey;
  /** Who (ids) doesn't have their key here yet or fails to decrypt: for their cards. */
  readonly onChange: (withoutKey: ReadonlySet<string>) => void;
}

/** A running exchange: the room's events go in here. */
export interface KeyExchange {
  /** A data message from `from` (undefined: the server's, or someone not known yet). */
  onData(data: Uint8Array, from: string | undefined, topic: string | undefined): void;
  /** Connected, or reconnected in full (to the others I'm someone new): `hello` to everyone. */
  onConnected(): void;
  onJoin(identity: string): void;
  onLeave(identity: string): void;
  /** The encryptor failed with someone's frames (undefined or me: only logged). */
  onEncryptionError(error: Error, identity: string | undefined): void;
  /** Stops: nothing more is sent nor set. */
  stop(): void;
  state(): KeyExchangeState;
}

/** What's known about another person in the room. */
interface Peer {
  /** Since when they're seen in the room (ms). */
  readonly since: number;
  /** Their public key and the channel with them; null until they send something. */
  pair: {
    readonly publicKey: string;
    readonly channel: Promise<CryptoKey>;
  } | null;
  /** Whether I already have their sender key, and when the last one arrived (ms). */
  hasKey: boolean;
  keyAt: number;
  /** Whether their frames fail to decrypt (since the last key of theirs that arrived). */
  failing: boolean;
  /** The times their key has been requested again, and the last one. */
  attempts: number;
  lastAttempt: number;
  /** The indexes of their keys I already have (a new one means they've rotated). */
  readonly indexes: Set<number>;
}

/** Starts the exchange for a room. Call it before connecting, so as not to lose any message. */
export function startKeyExchange<M>(
  room: KeyExchangeRoom,
  { me, identity, keys, sending, onChange }: KeyExchangeOptions<M>,
): KeyExchange {
  let alive = true;
  /**
   * `alive` is changed by other events while awaiting (`await`): after a wait it's read with
   * this, so that type analysis doesn't take it as fixed.
   */
  const stillAlive = (): boolean => alive;
  let rotations = 0;
  /** The key I'm encrypting with now, and the next one if I'm rotating. */
  let current: SenderKey = sending;
  let next: SenderKey | null = null;
  const peers = new Map<string, Peer>();
  let previous: ReadonlySet<string> = new Set();

  const peerOf = (id: string): Peer => {
    let peer = peers.get(id);
    if (!peer) {
      peer = {
        since: Date.now(),
        pair: null,
        hasKey: false,
        keyAt: 0,
        failing: false,
        attempts: 0,
        lastAttempt: 0,
        indexes: new Set(),
      };
      peers.set(id, peer);
    }
    return peer;
  };

  async function send(message: E2eeMessage, to?: string): Promise<void> {
    if (!alive || !room.isConnected()) return;
    try {
      await room.publish(writeE2eeMessage(message), E2EE_TOPIC, to);
    } catch (error) {
      console.warn('E2EE: could not send a key message.', error);
    }
  }

  const hello = (): E2eeMessage => ({ t: 'hello', v: 1, pk: identity.publicKey });

  /** Sends someone a key of mine, wrapped only for them. */
  async function giveKey(to: string, channel: CryptoKey, key: SenderKey): Promise<void> {
    const wrapped = await wrapSenderKey(channel, key.key, { from: me, to, index: key.index });
    await send({ t: 'key', v: 1, pk: identity.publicKey, index: key.index, ...wrapped }, to);
  }

  /** The one I use and, if I'm rotating, also the next one: whoever arrives in that second, too. */
  async function giveKeys(to: string, channel: CryptoKey): Promise<void> {
    for (const key of [current, next]) {
      if (key) await giveKey(to, channel, key);
    }
  }

  /** Who doesn't have a key yet (past the grace) or fails to decrypt: to the interface. */
  function notify(): void {
    const now = Date.now();
    const withoutKey = new Set<string>();
    for (const id of room.remoteIdentities()) {
      const peer = peers.get(id);
      if (!peer) continue;
      if (peer.failing || (!peer.hasKey && now - peer.since >= GRACE_MS)) withoutKey.add(id);
    }
    if (withoutKey.size === previous.size && [...withoutKey].every((id) => previous.has(id))) {
      return;
    }
    previous = withoutKey;
    onChange(withoutKey);
  }

  /** Asks someone for their key again (and reminds them of mine): `hello` only to them. */
  function requestKey(id: string, peer: Peer): void {
    const now = Date.now();
    if (peer.attempts >= ATTEMPTS || now - peer.lastAttempt < BETWEEN_ATTEMPTS_MS) return;
    peer.attempts++;
    peer.lastAttempt = now;
    void send(hello(), id);
  }

  async function onReceive(
    data: Uint8Array,
    from: string | undefined,
    topic: string | undefined,
  ): Promise<void> {
    // The identity is set by the server. Without one, it's either the server's own or from
    // someone who has just joined and I don't know yet (their `hello` arrives before the notice
    // that they joined): it's ignored, and that's why when someone joins I greet them myself
    // (`onJoin`).
    if (!alive || from === undefined || from === me) return;
    const message = readE2eeMessage(data, topic);
    if (!message) return;
    const peer = peerOf(from);
    // A new public key is another connection (or the first time): it starts over with it.
    let isNew = false;
    if (peer.pair?.publicKey !== message.pk) {
      const channel = pairwiseKey(identity, message.pk, room.name());
      channel.catch(() => undefined);
      peer.pair = { publicKey: message.pk, channel };
      peer.hasKey = false;
      peer.indexes.clear();
      isNew = true;
    }
    const pair = peer.pair;
    try {
      const channel = await pair.channel;
      if (message.t === 'hello' || isNew) await giveKeys(from, channel);
      if (message.t !== 'key') return;
      const key = await unwrapSenderKey(channel, message, {
        from,
        to: me,
        index: message.index,
      });
      if (!key) {
        console.warn(`E2EE: could not open the key from ${from}.`);
        return;
      }
      const material = await keys.material(key);
      // If meanwhile they've reconnected (another public key), this one is no longer valid.
      if (!stillAlive() || peer.pair !== pair) return;
      keys.set(from, material, message.index);
      // A key with a new index means they've rotated: the exchange works and, if something
      // fails again later, it can be requested again.
      if (peer.hasKey && !peer.indexes.has(message.index)) peer.attempts = 0;
      peer.indexes.add(message.index);
      peer.hasKey = true;
      peer.keyAt = Date.now();
      peer.failing = false;
      notify();
    } catch (error) {
      console.warn(`E2EE: could not use the message from ${from}.`, error);
    }
  }

  let rotating = false;
  let again = false;
  /** Changed by `rotate` from another call while this one awaits (see `stillAlive`). */
  const anotherRotation = (): boolean => again;

  /**
   * Someone has left: a new sender key for those who stay, and a second later it encrypts with
   * it. That way whoever leaves can't open what comes after even if they kept what the SFU
   * sends. If several leave at once, one more at the end, not one per each.
   */
  async function rotate(): Promise<void> {
    if (rotating) {
      again = true;
      return;
    }
    rotating = true;
    try {
      do {
        again = false;
        const created: SenderKey = {
          index: nextKeyIndex(current.index),
          key: newSenderKey(),
        };
        next = created;
        const material = await keys.material(created.key);
        await Promise.all(
          [...peers].map(async ([id, peer]) => {
            if (!peer.pair) return;
            try {
              await giveKey(id, await peer.pair.channel, created);
            } catch (error) {
              console.warn(`E2EE: could not give the new key to ${id}.`, error);
            }
          }),
        );
        await new Promise((done) => setTimeout(done, ROTATION_MARGIN_MS));
        if (!stillAlive()) return;
        keys.set(me, material, created.index);
        current = created;
        next = null;
        rotations++;
      } while (anotherRotation() && stillAlive());
    } finally {
      rotating = false;
    }
  }

  /** Every second: whoever is still without a key past the grace is asked again. */
  const check = (): void => {
    const now = Date.now();
    for (const id of room.remoteIdentities()) {
      const peer = peerOf(id);
      if (peer.failing || (!peer.hasKey && now - peer.since >= GRACE_MS)) requestKey(id, peer);
    }
    notify();
  };
  const timer = setInterval(check, CHECK_EVERY_MS);

  return {
    onData(data, from, topic) {
      void onReceive(data, from, topic);
    },
    onConnected() {
      void send(hello());
    },
    /**
     * Someone joins: I greet them too. Their `hello` to the whole room may reach me before the
     * notice that they joined, and then I ignore it (I don't know whose it is); with mine, the
     * exchange doesn't depend on who arrives first. It doesn't count as a retry.
     */
    onJoin(id) {
      peerOf(id);
      void send(hello(), id);
    },
    onLeave(id) {
      peers.delete(id);
      notify();
      // When I disconnect, livekit-client also "says goodbye" to everyone: that isn't rotating.
      if (alive && room.isConnected()) void rotate();
    },
    onEncryptionError(error, id) {
      if (id === undefined || id === me) {
        console.warn('E2EE:', error.message);
        return;
      }
      const peer = peerOf(id);
      const now = Date.now();
      // On joining, their first frames arrive a few milliseconds before their key: that isn't a
      // failure (neither "Encrypting…" is said nor a retry spent). Past the grace, `check` takes
      // care of whoever is still without a key. And the encryptor reports at most once per
      // second: the report of a frame from before the key may arrive right after setting it. If
      // the failure persists, it reports again.
      if (!peer.hasKey && now - peer.since < GRACE_MS) return;
      if (peer.hasKey && now - peer.keyAt < GRACE_MS) return;
      peer.failing = true;
      notify();
      requestKey(id, peer);
    },
    stop() {
      alive = false;
      clearInterval(timer);
    },
    state() {
      let withKey = 0;
      let total = 0;
      for (const id of room.remoteIdentities()) {
        total++;
        const peer = peers.get(id);
        if (peer?.hasKey && !peer.failing) withKey++;
      }
      return {
        keyIndex: current.index,
        rotations,
        peersWithKey: withKey,
        peersWithoutKey: total - withKey,
      };
    },
  };
}
