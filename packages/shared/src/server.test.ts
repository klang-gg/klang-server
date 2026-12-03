import { describe, expect, it } from 'vitest';

import { LANGUAGES } from './languages.js';
import {
  templateBlocks,
  channelNameSchema,
  normalizeChannelName,
  SERVER_TEMPLATES,
} from './server.js';

const TEMPLATES = SERVER_TEMPLATES;

const channelsOf = (
  template: (typeof TEMPLATES)[number],
  lang?: (typeof LANGUAGES)[number] | null,
) => templateBlocks(template, lang).flatMap((block) => block.channels);

describe('server templates', () => {
  it('come out in the creator language', () => {
    expect(channelsOf('scratch', 'es').map((c) => c.name)).toEqual(['general']);
    expect(channelsOf('scratch', 'de').map((c) => c.name)).toEqual(['allgemein']);
    expect(channelsOf('scratch', 'ja').map((c) => c.name)).toEqual(['一般']);
    expect(templateBlocks('study', 'es').map((b) => b.category)).toEqual(['Texto', 'Voz']);
    expect(channelsOf('study', 'fr').map((c) => c.name)).toEqual([
      'général',
      'notes',
      'questions',
      'Salle d’étude',
      'Pause',
    ]);
  });

  it('without a language, in English', () => {
    for (const noLang of [undefined, null]) {
      expect(templateBlocks('friends', noLang)).toEqual(templateBlocks('friends', 'en'));
    }
    expect(templateBlocks('community').map((b) => b.category)).toEqual([
      'Information',
      'Chat',
      'Voice',
    ]);
    expect(channelsOf('friends').map((c) => c.name)).toEqual([
      'general',
      'plans',
      'photos',
      'Lounge',
      'Gaming',
    ]);
  });

  it('in every language, the same shape and names that can be stored', () => {
    for (const template of TEMPLATES) {
      const shape = (lang: (typeof LANGUAGES)[number]) =>
        templateBlocks(template, lang).map((b) => [
          b.category === null,
          b.channels.map((c) => c.type),
        ]);
      for (const lang of LANGUAGES) {
        expect(shape(lang), `${template} in ${lang}`).toEqual(shape('en'));
        const channels = channelsOf(template, lang);
        for (const channel of channels) {
          // Text ones already go as they're stored: lower case and without spaces.
          expect(normalizeChannelName(channel.name, channel.type), `${lang}: ${channel.name}`).toBe(
            channel.name,
          );
          expect(
            channelNameSchema.safeParse(channel.name).success,
            `${lang}: ${channel.name}`,
          ).toBe(true);
        }
        // Two text channels with the same name in a new server couldn't be told apart.
        const textNames = channels.filter((c) => c.type === 'text').map((c) => c.name);
        expect(new Set(textNames).size, `${template} in ${lang}`).toBe(textNames.length);
      }
    }
  });
});
