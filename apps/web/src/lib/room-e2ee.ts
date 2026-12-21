/**
 * End-to-end encryption of a call, hooked to its LiveKit room (docs/05, end-to-end
 * encryption). The pure part (keys, wrapping, messages) is in `@klang/client/e2ee`, and the
 * exchange (who already has whose key, who ours is sent to, when it changes and what the
 * interface is told) in `@klang/client/key-exchange`, which the phone shares. Here, what is
 * the web's: livekit-client's worker and key provider, and the room's events.
 *
 * livekit-client encrypts and decrypts each frame in its worker (`livekit-client/e2ee-worker`);
 * the `keyProvider` gives it one key per participant (`sharedKey: false`). Sharing them is our
 * business, between the clients, through reliable data messages with the `klang.e2ee` topic:
 * neither the API nor LiveKit ever see them.
 *
 * Before connecting, at the same time as the token is requested (`prepareE2ee`): the ECDH
 * pair, the sender key (index 0, already set as mine) and the worker. It adds no wait: the
 * token takes longer. The rest (greeting, rotating, retrying) is the shared exchange's.
 *
 * This module loads `livekit-client`: it's only imported when joining voice, like the SDK.
 */
import { newSenderKey, createIdentity, senderKeyMaterial, type Identity } from '@klang/client/e2ee';
import {
  startKeyExchange,
  type KeyExchangeState,
  type SenderKey,
} from '@klang/client/key-exchange';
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

export type { KeyExchangeState } from '@klang/client/key-exchange';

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

export interface RoomE2eeOptions {
  /** Who (ids) doesn't have their key here yet or fails to decrypt: for their cards. */
  readonly onChange: (withoutKey: ReadonlySet<string>) => void;
}

/** What `attach` returns. */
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
  const exchange = startKeyExchange(
    {
      name: () => room.name,
      isConnected: () => room.state === ConnectionState.Connected,
      remoteIdentities: () => room.remoteParticipants.keys(),
      publish: (data, topic, to) =>
        room.localParticipant.publishData(data, {
          reliable: true,
          topic,
          ...(to === undefined ? {} : { destinationIdentities: [to] }),
        }),
    },
    {
      me,
      identity,
      sending,
      keys: {
        material: senderKeyMaterial,
        set: (id, material, index) => {
          provider.setKey(id, material, index);
        },
      },
      onChange,
    },
  );

  const onDataReceived = (
    data: Uint8Array,
    participant?: RemoteParticipant,
    _kind?: DataPacket_Kind,
    topic?: string,
  ): void => {
    exchange.onData(data, participant?.identity, topic);
  };
  const onConnected = (): void => {
    exchange.onConnected();
  };
  const onJoin = (participant: RemoteParticipant): void => {
    exchange.onJoin(participant.identity);
  };
  const onLeave = (participant: RemoteParticipant): void => {
    exchange.onLeave(participant.identity);
  };
  const onEncryptionError = (error: Error, participant?: Participant): void => {
    exchange.onEncryptionError(error, participant?.identity);
  };

  let released = false;
  const release = (disconnected?: Promise<unknown>): void => {
    exchange.stop();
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

  return { release, state: () => exchange.state() };
}
