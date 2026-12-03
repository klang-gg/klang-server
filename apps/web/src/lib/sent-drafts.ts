/**
 * What the composer sent, as it was typed (Klang 0.0.28.1).
 *
 * The composer turns `@Ana`, `#general` and `:gato:` into `<@1>`, `<#3>` and `<:gato:4>` on
 * sending. If the message doesn't go out, its text comes back to the field: it has to come back
 * as it was typed, not with the IDs (`<#2350037306…>` tells nobody anything). So each send is
 * remembered by its wire form for a while, with its mentions, and a failure finds it by that.
 */

export interface TypedDraft {
  /** The text as it was in the field (trimmed, as it was sent). */
  readonly text: string;
  /** What is seen (`@Ana`) → its wire form (`<@1>`), as the composer's mentions map. */
  readonly mentions: ReadonlyMap<string, string>;
}

/**
 * How many sends are remembered. A failure comes back within a second or two; a few cover
 * several messages sent in a row while offline.
 */
export const SENT_DRAFTS_KEPT = 10;

export class SentDrafts {
  private readonly byWire = new Map<string, TypedDraft>();

  /** Notes a send: its wire form and what was typed. The oldest goes past the cap. */
  remember(wire: string, draft: TypedDraft): void {
    this.byWire.delete(wire);
    this.byWire.set(wire, { text: draft.text, mentions: new Map(draft.mentions) });
    while (this.byWire.size > SENT_DRAFTS_KEPT) {
      const oldest = this.byWire.keys().next().value;
      if (oldest === undefined) break;
      this.byWire.delete(oldest);
    }
  }

  /**
   * What was typed for a wire form that came back, and forgets it; without it (an old one, or
   * something the composer didn't send), the wire form itself, with no mentions.
   */
  recall(wire: string): TypedDraft {
    const draft = this.byWire.get(wire);
    if (draft === undefined) return { text: wire, mentions: new Map() };
    this.byWire.delete(wire);
    return draft;
  }
}
