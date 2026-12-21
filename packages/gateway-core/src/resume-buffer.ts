/**
 * The resume buffer and the owner of each session.
 *
 * Each instance numbers and serves **its own** sessions; the buffer is mirrored in Valkey
 * so that, if this instance goes down, another one can resend what the client didn't have
 * time to process. That's what makes reconnecting to another instance neither lose nor
 * duplicate anything: the client says where it was and gets everything from there on.
 *
 * What it does **not** cover: if a session is left without any live instance, the events
 * published during that gap aren't stored anywhere. So when a session is torn down (its
 * connection closed and nobody took it over), its buffer is marked closed (`markClosed`): a
 * RESUME of it gets INVALID_SESSION, and the READY of the new session brings the state as it is
 * (docs/03, "Buffer de RESUME"). An instance that dies without closing (a crash) marks nothing.
 *
 * One per process (`createResumeBuffer`), with its key prefix: the people's gateway uses
 * `session:` and the bots' one (docs/12, 12.3) its own, so neither can resume the other's.
 */
import { RESUME_BUFFER_SIZE, RESUME_BUFFER_TTL_SECONDS } from '@klang/protocol';
import type { Valkey } from 'iovalkey';

import { seqOf } from './frames.js';

/**
 * The biggest frame that is mirrored as is (0.0.22). The buffer is renewed with every
 * heartbeat and lives 180 s past the connection: mirrored whole, a READY of up to a megabyte
 * per session (and the odd big `GUILD_CREATE`) was Valkey memory that one account opening
 * connections in a loop could fill.
 */
export const MAX_MIRRORED_FRAME_BYTES = 64 * 1024;

/** The people's gateway prefix: `session:{id}` (the buffer) and `session:{id}:user` (its owner). */
export const SESSION_KEY_PREFIX = 'session:';

/**
 * What's stored instead of a frame that isn't mirrored: only its `s`. Replaying it is
 * impossible, so a RESUME from before it gets INVALID_SESSION and identifies (a fresh READY),
 * and one from after it doesn't notice. The `READY` always goes like this: whoever resumes
 * already has it, and whoever doesn't needs a new one anyway.
 */
const GAP_PREFIX = '{"gap":true,';

function gapFrame(seq: number): string {
  return `${GAP_PREFIX}"s":${String(seq)}}`;
}

/**
 * The mark of a session that was torn down (`markClosed`): a gap past any `s` the session can
 * reach, so a RESUME from anywhere gets INVALID_SESSION. Its subscriptions are gone and nothing
 * published since is in the buffer: answering `RESUMED` would lose all of it without a word.
 */
const CLOSED_FRAME = gapFrame(Number.MAX_SAFE_INTEGER);

/** The frame as it goes into the buffer: itself, or its gap if it's too big (or `replayable: false`). */
export function mirrorOf(
  frame: string,
  replayable = true,
  maxBytes: number = MAX_MIRRORED_FRAME_BYTES,
): string {
  if (replayable && frame.length <= maxBytes) return frame;
  return gapFrame(seqOf(frame) ?? 0);
}

/**
 * Pushing a frame into a buffer with a size cap in bytes (`maxBufferBytes`, U20), in one step:
 * the frame goes in, its bytes are added to the buffer's counter (`{prefix}{id}:bytes`), and the
 * oldest frames go out while there are more than `size` or their bytes pass the cap. Lua's
 * `string.len` counts bytes, which is what Valkey keeps.
 *
 * KEYS: the buffer, its counter. ARGV: the frame, size, the cap in bytes, the TTL in seconds.
 */
const CAPPED_PUSH_SCRIPT = `
local total = redis.call('INCRBY', KEYS[2], string.len(ARGV[1]))
redis.call('RPUSH', KEYS[1], ARGV[1])
local size = tonumber(ARGV[2])
local cap = tonumber(ARGV[3])
local length = redis.call('LLEN', KEYS[1])
while length > 0 and (length > size or total > cap) do
  local dropped = redis.call('LPOP', KEYS[1])
  if not dropped then break end
  total = redis.call('INCRBY', KEYS[2], -string.len(dropped))
  length = length - 1
end
if length == 0 then
  redis.call('SET', KEYS[2], 0)
end
redis.call('EXPIRE', KEYS[1], ARGV[4])
redis.call('EXPIRE', KEYS[2], ARGV[4])
return total
`;

/** The script as a command of the connection (`EVALSHA`, loaded once). iovalkey can't type it. */
interface WithCappedPush {
  bufferCappedFrame(buffer: string, bytes: string, ...args: (string | number)[]): Promise<unknown>;
}

export interface ResumeResult {
  /** Frames after the last `seq` the client confirmed it processed. */
  readonly frames: readonly string[];
  /** Last `seq` in the buffer, so the session keeps numbering from there. */
  readonly lastSeq: number;
}

export interface ResumeBuffer {
  /** Stores an already-serialized frame in the session's buffer. */
  readonly bufferFrame: (sessionId: string, frame: string, replayable?: boolean) => Promise<void>;
  /**
   * The same for many sessions at once: an event fanned out to a whole server.
   *
   * It goes in **one** pipeline, a single round trip to Valkey for all of them, instead of
   * one transaction per session: with 500 recipients that was 500 MULTI/EXEC, and preparing
   * them cost more than writing to the sockets. Without MULTI, the three commands of each key
   * can interleave with another client's, but the only writer to a session's buffer is the
   * instance serving it, and a RESUME read landing between the RPUSH and the LTRIM would see
   * at most one extra frame, which the client discards by `s`.
   */
  readonly bufferFrames: (frames: readonly (readonly [string, string])[]) => Promise<void>;
  /**
   * Extends the buffer's life while the session is alive, and with it its owner's
   * (`rememberOwner`): if only the buffer was renewed, 3 minutes after the IDENTIFY it could
   * no longer be resumed (`ownerOf` gave null) and every reconnection ended in a full READY.
   */
  readonly touchBuffer: (sessionId: string) => Promise<void>;
  readonly dropBuffer: (sessionId: string) => Promise<void>;
  /**
   * The session was torn down: from now on a RESUME of it gets INVALID_SESSION (`CLOSED_FRAME`).
   * The mark goes into the buffer instead of deleting it so that a frame still on its way (a
   * fanout's mirror goes at the end, in one pipeline) can't recreate the buffer without it.
   */
  readonly markClosed: (sessionId: string) => Promise<void>;
  /**
   * Reads what the client is missing. Returns `null` if the buffer no longer exists (the TTL
   * passed, or the session never belonged to anyone), or if what's missing includes a frame
   * that wasn't mirrored (`mirrorOf`): then it's INVALID_SESSION.
   */
  readonly readResumeBuffer: (sessionId: string, fromSeq: number) => Promise<ResumeResult | null>;
  /**
   * Ties a `sessionId` to a user so that any instance can check, on resume, that whoever asks
   * is its owner. Without this, knowing someone else's `sessionId` would be enough to read
   * their events.
   */
  readonly rememberOwner: (sessionId: string, userId: bigint) => Promise<void>;
  readonly ownerOf: (sessionId: string) => Promise<bigint | null>;
  readonly forgetOwner: (sessionId: string) => Promise<void>;
}

export interface ResumeBufferOptions {
  /** The connection for commands (not the subscribed one). */
  readonly valkey: Valkey;
  /** By default `SESSION_KEY_PREFIX` (`session:`), the people's gateway's. */
  readonly keyPrefix?: string;
  /** Frames kept per session. By default `RESUME_BUFFER_SIZE`. */
  readonly size?: number;
  /** By default `RESUME_BUFFER_TTL_SECONDS`. */
  readonly ttlSeconds?: number;
  /** By default `MAX_MIRRORED_FRAME_BYTES`. */
  readonly maxMirroredFrameBytes?: number;
  /**
   * The most a session's buffer may take in Valkey, in bytes (the bot gateway's: 5 MB, U20).
   * Past it the oldest frames go, as past `size`, and a resume from before them is
   * `INVALID_SESSION`: what it missed isn't all there. Unset (the people's gateway), only
   * `size` counts, as before.
   */
  readonly maxBufferBytes?: number;
}

export function createResumeBuffer(options: ResumeBufferOptions): ResumeBuffer {
  const { valkey } = options;
  const prefix = options.keyPrefix ?? SESSION_KEY_PREFIX;
  const size = options.size ?? RESUME_BUFFER_SIZE;
  const ttlSeconds = options.ttlSeconds ?? RESUME_BUFFER_TTL_SECONDS;
  const maxBytes = options.maxMirroredFrameBytes ?? MAX_MIRRORED_FRAME_BYTES;

  const maxBufferBytes = options.maxBufferBytes ?? null;

  const bufferKey = (sessionId: string): string => `${prefix}${sessionId}`;
  const ownerKey = (sessionId: string): string => `${prefix}${sessionId}:user`;
  const bytesKey = (sessionId: string): string => `${prefix}${sessionId}:bytes`;

  if (maxBufferBytes !== null) {
    valkey.defineCommand('bufferCappedFrame', { numberOfKeys: 2, lua: CAPPED_PUSH_SCRIPT });
  }

  /** The capped push's arguments, for a command or a pipeline. */
  function cappedArgs(
    sessionId: string,
    mirrored: string,
  ): [string, string, ...(string | number)[]] {
    return [
      bufferKey(sessionId),
      bytesKey(sessionId),
      mirrored,
      size,
      maxBufferBytes ?? 0,
      ttlSeconds,
    ];
  }

  async function bufferFrame(sessionId: string, frame: string, replayable = true): Promise<void> {
    const key = bufferKey(sessionId);
    if (maxBufferBytes !== null) {
      await (valkey as unknown as WithCappedPush).bufferCappedFrame(
        ...cappedArgs(sessionId, mirrorOf(frame, replayable, maxBytes)),
      );
      return;
    }

    await valkey
      .multi()
      .rpush(key, mirrorOf(frame, replayable, maxBytes))
      .ltrim(key, -size, -1)
      .expire(key, ttlSeconds)
      .exec();
  }

  async function bufferFrames(frames: readonly (readonly [string, string])[]): Promise<void> {
    if (frames.length === 0) return;

    const pipeline = valkey.pipeline();
    for (const [sessionId, frame] of frames) {
      if (maxBufferBytes !== null) {
        void (pipeline as unknown as WithCappedPush).bufferCappedFrame(
          ...cappedArgs(sessionId, mirrorOf(frame, true, maxBytes)),
        );
        continue;
      }
      const key = bufferKey(sessionId);
      pipeline
        .rpush(key, mirrorOf(frame, true, maxBytes))
        .ltrim(key, -size, -1)
        .expire(key, ttlSeconds);
    }

    // `exec` doesn't reject when a single command fails: it returns the error in its place.
    for (const [error] of (await pipeline.exec()) ?? []) {
      if (error) throw error;
    }
  }

  async function touchBuffer(sessionId: string): Promise<void> {
    const pipeline = valkey
      .pipeline()
      .expire(bufferKey(sessionId), ttlSeconds)
      .expire(ownerKey(sessionId), ttlSeconds);
    if (maxBufferBytes !== null) pipeline.expire(bytesKey(sessionId), ttlSeconds);
    await pipeline.exec();
  }

  async function dropBuffer(sessionId: string): Promise<void> {
    if (maxBufferBytes !== null) await valkey.del(bufferKey(sessionId), bytesKey(sessionId));
    else await valkey.del(bufferKey(sessionId));
  }

  async function markClosed(sessionId: string): Promise<void> {
    await bufferFrame(sessionId, CLOSED_FRAME);
  }

  async function readResumeBuffer(
    sessionId: string,
    fromSeq: number,
  ): Promise<ResumeResult | null> {
    const stored = await valkey.lrange(bufferKey(sessionId), 0, -1);
    if (stored.length === 0) return null;

    const frames: string[] = [];
    let lastSeq = fromSeq;
    let first = true;

    for (const frame of stored) {
      const seq = seqOf(frame);
      if (seq === null) continue;

      // With a cap, the oldest frames go (by number or by bytes): if the first one kept is
      // past the one after `fromSeq`, what it missed isn't all there any more.
      if (first && maxBufferBytes !== null && seq > fromSeq + 1) return null;
      first = false;
      lastSeq = Math.max(lastSeq, seq);
      if (seq <= fromSeq) continue;
      if (frame.startsWith(GAP_PREFIX)) return null;
      frames.push(frame);
    }

    return { frames, lastSeq };
  }

  async function rememberOwner(sessionId: string, userId: bigint): Promise<void> {
    await valkey.set(ownerKey(sessionId), userId.toString(), 'EX', ttlSeconds);
  }

  async function ownerOf(sessionId: string): Promise<bigint | null> {
    const stored = await valkey.get(ownerKey(sessionId));
    return stored === null ? null : BigInt(stored);
  }

  async function forgetOwner(sessionId: string): Promise<void> {
    await valkey.del(ownerKey(sessionId));
  }

  return {
    bufferFrame,
    bufferFrames,
    touchBuffer,
    dropBuffer,
    markClosed,
    readResumeBuffer,
    rememberOwner,
    ownerOf,
    forgetOwner,
  };
}
