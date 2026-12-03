import { describe, expect, it } from 'vitest';

import {
  pickBySource,
  pickByName,
  isAmbiguous,
  searchNames,
  normalizeName,
  type IgdbGame,
} from './match.js';

/**
 * Matching with IGDB without the network: normalisation, aliases and, above all, that
 * doubtful ones are left without a cover (better that than another game's).
 */
function game(id: number, name: string, extra: Partial<IgdbGame> = {}): IgdbGame {
  return {
    id,
    name,
    alternativeNames: [],
    gameType: 0,
    versionOf: null,
    cover: `co${String(id)}`,
    ...extra,
  };
}

describe('name normalisation', () => {
  it('without accents, trademarks, uppercase or punctuation', () => {
    expect(normalizeName('Tom Clancy’s Rainbow Six® Siege')).toBe(
      normalizeName("Tom Clancy's Rainbow Six Siege"),
    );
    expect(normalizeName('  POKÉMON™  Legends: Arceus ')).toBe('pokemon legends arceus');
    expect(normalizeName('Ori & the Blind Forest')).toBe('ori and the blind forest');
    expect(normalizeName('Half-Life 2')).toBe('half life 2');
  });

  it('numbers count: "Half-Life" and "Half-Life 2" are not the same', () => {
    expect(normalizeName('Half-Life')).not.toBe(normalizeName('Half-Life 2'));
  });

  it('keeps letters from other alphabets', () => {
    expect(normalizeName('原神')).toBe('原神');
    expect(normalizeName('Мор (Утопия)')).toBe('мор утопия');
  });
});

describe('doubtful names', () => {
  it('very short, only numbers or a generic word', () => {
    for (const name of ['go', '2048', 'game', 'launcher', 'demo', '']) {
      expect(isAmbiguous(normalizeName(name))).toBe(true);
    }
    for (const name of ['Hades', 'Doom', 'Celeste', 'CS2']) {
      expect(isAmbiguous(normalizeName(name))).toBe(false);
    }
  });

  it('the names to search drop doubtful and repeated ones', () => {
    expect(searchNames('VALORANT', ['Valorant', 'game', 'Riot Shooter'])).toEqual([
      'VALORANT',
      'Riot Shooter',
    ]);
  });
});

describe('choosing by name', () => {
  it('the exact name, even if case and punctuation change', () => {
    expect(pickByName({ name: 'HADES' }, [game(1, 'Hades'), game(2, 'Hades II')])).toEqual({
      igdbId: 1,
      cover: 'co1',
    });
  });

  it('two games with the same name: neither (Doom from 1993 and from 2016)', () => {
    expect(pickByName({ name: 'Doom' }, [game(1, 'Doom'), game(2, 'DOOM')])).toBeNull();
    // Even if both are well known: neither has ten times more ratings.
    expect(
      pickByName({ name: 'Doom' }, [
        game(673, 'Doom', { ratingCount: 700 }),
        game(7351, 'Doom', { ratingCount: 1500 }),
      ]),
    ).toBeNull();
  });

  // Real IGDB cases (October 2026).
  it('Hades from 2020 versus the one from 1995: the one people know', () => {
    expect(
      pickByName({ name: 'Hades' }, [
        game(113112, 'Hades', { ratingCount: 1782, platforms: [6, 14, 48] }),
        game(80529, 'Hades', { ratingCount: 0, platforms: [6] }),
      ]),
    ).toEqual({ igdbId: 113112, cover: 'co113112' });
    // With few ratings it isn't decided by them.
    expect(
      pickByName({ name: 'Hades' }, [
        game(1, 'Hades', { ratingCount: 5 }),
        game(2, 'Hades', { ratingCount: 0 }),
      ]),
    ).toBeNull();
  });

  it('only those released on computer: Among Us for Game Boy or iOS do not count', () => {
    expect(
      pickByName({ name: 'Among Us' }, [
        game(111469, 'Among Us', { platforms: [6, 14, 48] }),
        game(353925, 'Among Us', { platforms: [33] }),
        game(230236, 'Among Us', { platforms: [39] }),
      ]),
    ).toEqual({ igdbId: 111469, cover: 'co111469' });
  });

  it('the port of a game that has also been released: the game, not the port', () => {
    expect(
      pickByName({ name: 'Stardew Valley' }, [
        game(10, 'Stardew Valley'),
        game(11, 'Stardew Valley', { gameType: 11, parentGame: 10 }),
      ]),
    ).toEqual({ igdbId: 10, cover: 'co10' });
  });

  it('a main game and a remaster with the same name: the main one', () => {
    expect(
      pickByName({ name: 'Myst' }, [game(1, 'Myst'), game(2, 'Myst', { gameType: 9 })]),
    ).toEqual({ igdbId: 1, cover: 'co1' });
  });

  it('two with the same name, but one is an edition of the other: the original', () => {
    expect(
      pickByName({ name: 'Celeste' }, [game(1, 'Celeste'), game(2, 'Celeste', { versionOf: 1 })]),
    ).toEqual({ igdbId: 1, cover: 'co1' });
  });

  it('DLCs, packs, mods and updates do not count', () => {
    expect(
      pickByName({ name: 'Terraria' }, [
        game(1, 'Terraria'),
        game(2, 'Terraria', { gameType: 1 }),
        game(3, 'Terraria', { gameType: 5 }),
        game(4, 'Terraria', { gameType: 14 }),
      ]),
    ).toEqual({ igdbId: 1, cover: 'co1' });
    // If only the DLC remains, nothing.
    expect(pickByName({ name: 'Terraria' }, [game(2, 'Terraria', { gameType: 1 })])).toBeNull();
  });

  it('by alias: ours against their name, or ours against their alternatives', () => {
    expect(
      pickByName({ name: 'PUBG: BATTLEGROUNDS', aliases: ["PLAYERUNKNOWN'S BATTLEGROUNDS"] }, [
        game(7, "PlayerUnknown's Battlegrounds"),
      ]),
    ).toEqual({ igdbId: 7, cover: 'co7' });
    expect(
      pickByName({ name: 'Counter-Strike 2' }, [
        game(8, 'Counter-Strike: Global Offensive', { alternativeNames: ['Counter-Strike 2'] }),
      ]),
    ).toEqual({ igdbId: 8, cover: 'co8' });
  });

  it('the exact name beats an alias: the step below is not looked at', () => {
    expect(
      pickByName({ name: 'Rust', aliases: ['Rust Game'] }, [
        game(1, 'Rust'),
        game(2, 'Rust Game'),
        game(3, 'Otro', { alternativeNames: ['Rust'] }),
      ]),
    ).toEqual({ igdbId: 1, cover: 'co1' });
  });

  it('if the name is ambiguous among several, it does not drop down to the aliases (which are more so)', () => {
    expect(
      pickByName({ name: 'Prey', aliases: ['Prey 2017'] }, [
        game(1, 'Prey'),
        game(2, 'Prey'),
        game(3, 'Prey 2017'),
      ]),
    ).toBeNull();
  });

  it('a doubtful name is neither searched nor matched', () => {
    expect(pickByName({ name: 'Game' }, [game(1, 'Game')])).toBeNull();
    expect(pickByName({ name: '2048' }, [game(1, '2048')])).toBeNull();
  });

  it('candidates from other games in the batch do not slip through', () => {
    expect(pickByName({ name: 'Hollow Knight' }, [game(1, 'Hollow Knight: Silksong')])).toBeNull();
  });

  it('matched without a cover: the id, with cover null', () => {
    expect(pickByName({ name: 'Hades' }, [game(1, 'Hades', { cover: null })])).toEqual({
      igdbId: 1,
      cover: null,
    });
  });
});

describe('choosing by source', () => {
  it('a Discord or Steam id that leads to one game', () => {
    expect(pickBySource([game(5, 'VALORANT')])).toEqual({ igdbId: 5, cover: 'co5' });
  });

  it('to several: the only one that is not an edition; otherwise, none', () => {
    expect(pickBySource([game(5, 'A'), game(6, 'A GOTY', { versionOf: 5 })])).toEqual({
      igdbId: 5,
      cover: 'co5',
    });
    expect(pickBySource([game(5, 'A'), game(6, 'B')])).toBeNull();
  });

  it('the same game repeated (several rows with the same id) is one', () => {
    expect(pickBySource([game(5, 'A'), game(5, 'A')])).toEqual({ igdbId: 5, cover: 'co5' });
  });
});
