/**
 * The catalogue in Stripe (Klang 0.0.29, docs/06, "Stripe directo"): one product per plan and
 * tier and one for the Overture Pass, with their prices found by `lookup_key` (`plus_month` …
 * `tier2_year`, `overture`), never by ids pasted in the env. `pnpm --filter @klang/api products`
 * creates them (cli/products.ts); the API only reads them, with a few minutes of memory.
 */
import { CURRENCIES, type Product } from '@klang/shared';

import { LOOKUP_KEYS, catalogOf, type CatalogEntry, type LookupKey } from './stripe.js';
import { stripe } from './stripe.js';

/** Stripe Tax's category for all of them: "SaaS - personal use" (S4, docs/07). */
export const TAX_CODE = 'txcd_10103000';

/** The price's own currency; the others go in its `currency_options`, with the same number (S2). */
export const PRIMARY_CURRENCY = CURRENCIES[0].toLowerCase();
export const OTHER_CURRENCIES = CURRENCIES.slice(1).map((c) => c.toLowerCase());

/** What a product of ours is, in its metadata: `klang_product`. */
export const PRODUCT_METADATA_KEY = 'klang_product';

export type CatalogueProduct = Product | 'overture';

/**
 * In English, the default language: Stripe shows them in the Checkout, the invoices and the
 * portal whatever language the buyer speaks, and doesn't translate them. The same as Polar's.
 */
export const PRODUCT_TEXTS: Record<CatalogueProduct, { name: string; description: string }> = {
  plus: {
    name: 'Klang Plus',
    description:
      '100 MB files, 25 GB of storage, your screen at 1080p 60, your voice at 128 kbps, an animated profile and 10 custom themes.',
  },
  pro: {
    name: 'Klang Pro',
    description:
      '500 MB files, 100 GB of storage, your screen at 1440p 60, your voice at 256 kbps, 50 custom themes and a Tier 1 for one server.',
  },
  tier1: {
    name: 'Server Tier 1',
    description:
      'Screen at 1080p 60, voice at 128 kbps, 5 screens per channel, 100 MB files, animated icon and banner, and 50 server emoji.',
  },
  tier2: {
    name: 'Server Tier 2',
    description:
      'Screen at 1440p 60, voice at 256 kbps, 10 screens per channel, 250 MB files, 500 channels, a custom invite link and 100 server emoji.',
  },
  overture: {
    name: 'Klang Overture Pass',
    description:
      'A one-time founding pass, numbered from #001 to #500: Pro for as long as Klang runs, a numbered badge, Tier 1 for a server, three months of Plus to give away, Overture themes and the Overture server.',
  },
};

/** The product a catalogue entry belongs to. */
export function productOf(entry: CatalogEntry): CatalogueProduct {
  return entry.kind === 'overture' ? 'overture' : entry.product;
}

// --- Reading it, for the Checkout ---

/** A few minutes: a price changed with the CLI is seen without restarting. */
const CATALOGUE_TTL_MS = 5 * 60 * 1000;

let cached: {
  readonly byKey: ReadonlyMap<LookupKey, string>;
  readonly byId: ReadonlyMap<string, LookupKey>;
  readonly until: number;
} | null = null;

async function readCatalogue(force = false): Promise<NonNullable<typeof cached>> {
  if (!force && cached && cached.until > Date.now()) return cached;
  // The nine lookup keys in one call (Stripe takes up to ten).
  const prices = await stripe().prices.list({
    lookup_keys: [...LOOKUP_KEYS],
    active: true,
    limit: 10,
  });
  const byKey = new Map<LookupKey, string>();
  const byId = new Map<string, LookupKey>();
  for (const price of prices.data) {
    const key = price.lookup_key;
    if (key === null || catalogOf(key) === null) continue;
    byKey.set(key as LookupKey, price.id);
    byId.set(price.id, key as LookupKey);
  }
  cached = { byKey, byId, until: Date.now() + CATALOGUE_TTL_MS };
  return cached;
}

/** The id of the price to sell for a lookup key. Throws if the catalogue doesn't have it. */
export async function priceIdOf(lookupKey: LookupKey): Promise<string> {
  const id = (await readCatalogue()).byKey.get(lookupKey);
  if (id === undefined) {
    throw new Error(
      `Stripe doesn't have the price ${lookupKey}: run pnpm --filter @klang/api products.`,
    );
  }
  return id;
}

/**
 * The lookup key of a price known only by its id (a schedule's phase, when Stripe didn't expand
 * it), or null if it isn't one of the prices on sale. Looked up once more if it's not in memory:
 * it may have been created a moment ago.
 */
export async function lookupKeyOfPriceId(priceId: string): Promise<LookupKey | null> {
  const found = (await readCatalogue()).byId.get(priceId);
  if (found) return found;
  return (await readCatalogue(true)).byId.get(priceId) ?? null;
}

/** For the tests and the CLI: the next read goes to Stripe. */
export function forgetCatalogue(): void {
  cached = null;
}
