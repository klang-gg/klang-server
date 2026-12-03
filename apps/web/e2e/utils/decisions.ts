import type { Locator, Page } from '@playwright/test';

import { expect } from './test.js';

/**
 * Filling the panel's decision dialog (docs/18, deciding), in Spanish like the rest of the
 * suite: the reason from the catalog (searched by its name), then what the screen asks for.
 * The same dialog removes messages and what a profile or a server shows.
 */
export async function fillDecision(
  dialog: Locator,
  options: {
    /** The catalog reason, as the panel names it ("Spam", "Acoso"). Skipped if it's already it. */
    readonly reason: string;
    /** The type, as its button says ("Aviso", "Suspender", "Limitar funciones", "Expulsar"). */
    readonly type?: string;
    /** The duration button, as it reads in the panel. */
    readonly duration?: string;
    /** The features of a limit, as their rows say ("Mensajes directos"). */
    readonly limits?: readonly string[];
    readonly statement?: string;
    readonly internalNote?: string;
    /** A restricted reason: the two confirmations. */
    readonly restricted?: {
      readonly authority: 'Hecho' | 'No hace falta';
      readonly reference?: string;
    };
  },
): Promise<void> {
  const chosen = dialog.locator('[data-reason-chosen]');
  if ((await chosen.count()) > 0) {
    if (!(await chosen.textContent())?.includes(options.reason)) {
      await chosen.getByRole('button', { name: 'Cambiar' }).click();
    }
  }
  if ((await chosen.count()) === 0) {
    await dialog.getByRole('combobox').fill(options.reason);
    // The option's name carries its treatment tag ("Amenazas Protegido"): by its own text.
    await dialog
      .getByRole('option')
      .filter({ has: dialog.page().getByText(options.reason, { exact: true }) })
      .first()
      .click();
  }
  await expect(chosen).toContainText(options.reason);
  if (options.restricted) {
    await dialog.getByText('La prueba está guardada', { exact: true }).click();
    await dialog.getByText(options.restricted.authority, { exact: true }).click();
    if (options.restricted.reference) {
      await dialog
        .getByPlaceholder('Su referencia, si la han dado')
        .fill(options.restricted.reference);
    }
  }
  if (options.type) {
    await dialog
      .getByRole('group', { name: 'Qué' })
      .getByRole('button', { name: options.type, exact: true })
      .click();
  }
  if (options.duration) {
    await dialog
      .getByRole('group', { name: 'Cuánto tiempo' })
      .getByRole('button', { name: options.duration, exact: true })
      .click();
  }
  for (const limit of options.limits ?? []) {
    await dialog.getByText(limit, { exact: true }).click();
  }
  if (options.statement !== undefined) {
    await dialog.getByRole('textbox', { name: /^Nota para / }).fill(options.statement);
  }
  await dialog
    .getByRole('textbox', { name: 'Nota interna', exact: true })
    .fill(options.internalNote ?? 'Revisado por el equipo en la prueba.');
}

/** The decision dialog that's open, by its title. */
export function decisionDialog(page: Page, title: string | RegExp): Locator {
  return page.getByRole('dialog', { name: title });
}

/** Presses the dialog's action (the red button that says what happens) and waits for it to close. */
export async function confirmDecision(dialog: Locator): Promise<void> {
  const decide = dialog.locator('[data-decide]');
  await expect(decide).toBeEnabled();
  await decide.click();
  await expect(dialog).toHaveCount(0);
}
