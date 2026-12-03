/**
 * End-to-end encryption of a call, hooked to its LiveKit room (docs/05, end-to-end
 * encryption). The pure part (keys, wrapping, messages) is in `e2ee.ts`; here, the
 * exchange: who already has whose key, who ours is sent to, when it changes and what the
 * interface is told.
 *
 * livekit-client encrypts and decrypts each frame in its worker (`livekit-client/e2ee-worker`);
 * the `keyProvider` gives it one key per participant (`sharedKey: false`). Sharing them is our
 * business, between the clients, through reliable data messages with the `klang.e2ee` topic:
 * neither the API nor LiveKit ever see them.
 *
 * 1. Before connecting, at the same time as the token is requested (`prepareE2ee`): the ECDH
 *    pair, the sender key (index 0, already set as mine) and the worker. It adds no wait: the
 *    token takes longer.
 * 2. On connecting, `hello` to the whole room. Whoever receives it (or receives any message
 *    with a public key they didn't have) sends me their key, only to me; I do the same.
 * 3. When someone leaves, a new sender key (the next index) for those who stay, and a second
 *    later it starts encrypting with it.
 * 4. If my key doesn't reach someone or I don't have theirs (or decrypting fails), `hello` is
 *    sent to them again, three times at most, and their card says "Encrypting…".
 *
 * This module loads `livekit-client`: it's only imported when joining voice, like the SDK.
 */
import { E2EE_TOPIC, type E2eeMessage } from '@klang/shared';
import {
  BaseKeyProvider,
  ConnectionState,
  RoomEvent,
  isE2EESupported,
  type DataPacket_Kind,
  type Participant,
  type RemoteParticipant,
  type Room,
} from 'livekit-client';
import E2eeWorker from 'livekit-client/e2ee-worker?worker';

import {
  pairwiseKey,
  newSenderKey,
  createIdentity,
  unwrapSenderKey,
  wrapSenderKey,
  writeE2eeMessage,
  readE2eeMessage,
  senderKeyMaterial,
  nextKeyIndex,
  type Identity,
} from './e2ee.js';

/** How long until encrypting with a new key starts after sending it (docs/05). */
const ROTATION_MARGIN_MS = 1000;
/** How long the key of someone who just arrived is awaited before saying "Encrypting…". */
const GRACE_MS = 2000;
/** How often who is still without a key is checked. */
const CHECK_EVERY_MS = 1000;
/** How many times someone's key is requested again, and with how much in between. */
const ATTEMPTS = 3;
const BETWEEN_ATTEMPTS_MS = 2000;

/**
 * livekit-client's `keyProvider` with one key per participant. Without "ratchet": each new key
 * is shared by whoever sends, it isn't derived from the previous one, so if a frame doesn't
 * open there's nothing to derive (it's requested again). `failureTolerance: -1`: a key is
 * never taken as bad, and the one arriving late is valid as soon as it arrives.
 */
class PeerKeyProvider extends BaseKeyProvider {
  constructor() {
    super({ sharedKey: false, ratchetWindowSize: 0, failureTolerance: -1 });
  }

  /** Someone's (or my) sender key at that index, and it becomes the current one. */
  setKey(identity: string, material: CryptoKey, index: number): void {
    this.onSetEncryptionKey(material, identity, index);
  }
}

/** The browser can't encrypt the frames (`isE2EESupported()`): the call isn't joined. */
export class E2eeUnsupportedError extends Error {
  constructor() {
    super('This browser cannot do end-to-end encryption (no Insertable Streams).');
    this.name = 'E2eeUnsupportedError';
  }
}

/** A sender key of mine and its index in the ring. */
interface SenderKey {
  readonly index: number;
  readonly key: Uint8Array<ArrayBuffer>;
}

export interface RoomE2eeOptions {
  /** Who (ids) doesn't have their key here yet or fails to decrypt: for their cards. */
  readonly onChange: (withoutKey: ReadonlySet<string>) => void;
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

/** What `enganchar` returns. */
export interface KeyExchange {
  /** Stops listening and, once the room has disconnected, stops the worker. */
  release(disconnected?: Promise<unknown>): void;
  state(): KeyExchangeState;
}

/** A call's encryption, prepared before connecting. */
export interface PreparedE2ee {
  /** What's passed to `new Room({ e2ee })`. */
  readonly options: { readonly keyProvider: BaseKeyProvider; readonly worker: Worker };
  /**
   * Hooks the key exchange to the room (before `connect`, so as not to lose any message).
   * Returns how to release it and how it's going.
   */
  attach(room: Room, options: RoomE2eeOptions): KeyExchange;
  /** If in the end the call isn't joined: stops the worker. */
  discard(): void;
}

/**
 * What comes before connecting, at the same time as the token: checking that the browser can,
 * starting the worker and creating the ECDH pair and the sender key. `me` is my id: the
 * identity the API puts in the token.
 */
export async function prepareE2ee(me: string): Promise<PreparedE2ee> {
  if (!isE2EESupported()) throw new E2eeUnsupportedError();
  const worker = new E2eeWorker({ name: 'klang-e2ee' });
  try {
    const key = newSenderKey();
    const [identity, material] = await Promise.all([createIdentity(), senderKeyMaterial(key)]);
    const provider = new PeerKeyProvider();
    provider.setKey(me, material, 0);
    return {
      options: { keyProvider: provider, worker },
      attach: (room, options) =>
        exchangeKeys(room, { me, identity, provider, worker, sending: { index: 0, key } }, options),
      discard: () => {
        worker.terminate();
      },
    };
  } catch (error) {
    worker.terminate();
    throw error;
  }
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

function exchangeKeys(
  room: Room,
  {
    me,
    identity,
    provider,
    worker,
    sending,
  }: {
    readonly me: string;
    readonly identity: Identity;
    readonly provider: PeerKeyProvider;
    readonly worker: Worker;
    readonly sending: SenderKey;
  },
  { onChange }: RoomE2eeOptions,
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
    if (!alive || room.state !== ConnectionState.Connected) return;
    try {
      await room.localParticipant.publishData(writeE2eeMessage(message), {
        reliable: true,
        topic: E2EE_TOPIC,
        ...(to === undefined ? {} : { destinationIdentities: [to] }),
      });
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
    for (const participant of room.remoteParticipants.values()) {
      const peer = peers.get(participant.identity);
      if (!peer) continue;
      if (peer.failing || (!peer.hasKey && now - peer.since >= GRACE_MS)) {
        withoutKey.add(participant.identity);
      }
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
    participant?: RemoteParticipant,
    _kind?: DataPacket_Kind,
    topic?: string,
  ): Promise<void> {
    // The identity is set by the server. Without a participant, it's either the server's own
    // or from someone who has just joined and I don't know yet (their `hello` arrives before
    // the notice that they joined): it's ignored, and that's why when someone joins I greet
    // them myself (`onJoin`).
    if (!alive || !participant || participant.identity === me) return;
    const message = readE2eeMessage(data, topic);
    if (!message) return;
    const from = participant.identity;
    const peer = peerOf(from);
    // A new public key is another connection (or the first time): it starts over with it.
    let isNew = false;
    if (peer.pair?.publicKey !== message.pk) {
      const channel = pairwiseKey(identity, message.pk, room.name);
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
      const material = await senderKeyMaterial(key);
      // If meanwhile they've reconnected (another public key), this one is no longer valid.
      if (!stillAlive() || peer.pair !== pair) return;
      provider.setKey(from, material, message.index);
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
        const material = await senderKeyMaterial(created.key);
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
        provider.setKey(me, material, created.index);
        current = created;
        next = null;
        rotations++;
      } while (anotherRotation() && stillAlive());
    } finally {
      rotating = false;
    }
  }

  const onDataReceived = (
    data: Uint8Array,
    participant?: RemoteParticipant,
    kind?: DataPacket_Kind,
    topic?: string,
  ): void => {
    void onReceive(data, participant, kind, topic);
  };
  const onConnected = (): void => {
    void send(hello());
  };
  /**
   * Someone joins: I greet them too. Their `hello` to the whole room may reach me before the
   * notice that they joined, and then I ignore it (I don't know whose it is); with mine, the
   * exchange doesn't depend on who arrives first. It doesn't count as a retry.
   */
  const onJoin = (participant: RemoteParticipant): void => {
    peerOf(participant.identity);
    void send(hello(), participant.identity);
  };
  const onLeave = (participant: RemoteParticipant): void => {
    peers.delete(participant.identity);
    notify();
    // When I disconnect, livekit-client also "says goodbye" to everyone: that isn't rotating.
    if (alive && room.state === ConnectionState.Connected) void rotate();
  };
  const onEncryptionError = (error: Error, participant?: Participant): void => {
    if (!participant || participant.identity === me) {
      console.warn('E2EE:', error.message);
      return;
    }
    const peer = peerOf(participant.identity);
    const now = Date.now();
    // On joining, their first frames arrive a few milliseconds before their key: that isn't a
    // failure (neither "Encrypting…" is said nor a retry spent). Past the grace, `check` takes
    // care of whoever is still without a key. And the worker reports through `postMessage` and
    // at most once per second: the report of a frame from before the key may arrive right
    // after setting it. If the failure persists, the worker reports again.
    if (!peer.hasKey && now - peer.since < GRACE_MS) return;
    if (peer.hasKey && now - peer.keyAt < GRACE_MS) return;
    peer.failing = true;
    notify();
    requestKey(participant.identity, peer);
  };
  /** Every second: whoever is still without a key past the grace is asked again. */
  const check = (): void => {
    const now = Date.now();
    for (const participant of room.remoteParticipants.values()) {
      const peer = peerOf(participant.identity);
      if (peer.failing || (!peer.hasKey && now - peer.since >= GRACE_MS)) {
        requestKey(participant.identity, peer);
      }
    }
    notify();
  };
  const timer = setInterval(check, CHECK_EVERY_MS);

  let released = false;
  const release = (disconnected?: Promise<unknown>): void => {
    alive = false;
    clearInterval(timer);
    if (released) return;
    released = true;
    room
      .off(RoomEvent.DataReceived, onDataReceived)
      .off(RoomEvent.Connected, onConnected)
      .off(RoomEvent.Reconnected, onConnected)
      .off(RoomEvent.ParticipantConnected, onJoin)
      .off(RoomEvent.ParticipantDisconnected, onLeave)
      .off(RoomEvent.EncryptionError, onEncryptionError)
      .off(RoomEvent.Disconnected, onDisconnected);
    // The worker is ours (livekit-client doesn't stop it): once the room no longer uses it.
    void (disconnected ?? Promise.resolve()).finally(() => {
      worker.terminate();
    });
  };
  const onDisconnected = (): void => {
    release();
  };

  room
    .on(RoomEvent.DataReceived, onDataReceived)
    .on(RoomEvent.Connected, onConnected)
    // After a full reconnection, to the others I'm someone new: I greet again.
    .on(RoomEvent.Reconnected, onConnected)
    .on(RoomEvent.ParticipantConnected, onJoin)
    .on(RoomEvent.ParticipantDisconnected, onLeave)
    .on(RoomEvent.EncryptionError, onEncryptionError)
    .on(RoomEvent.Disconnected, onDisconnected);

  const state = (): KeyExchangeState => {
    let withKey = 0;
    for (const participant of room.remoteParticipants.values()) {
      const peer = peers.get(participant.identity);
      if (peer?.hasKey && !peer.failing) withKey++;
    }
    return {
      keyIndex: current.index,
      rotations,
      peersWithKey: withKey,
      peersWithoutKey: room.remoteParticipants.size - withKey,
    };
  };

  return { release, state };
}
