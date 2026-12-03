import { execSync } from 'node:child_process';

import { expect, test } from './utils/test.js';

/**
 * The closed beta (phase 9). It only makes sense with the API started with
 * `BETA_CLOSED=true`, which isn't how CI runs (the suite creates accounts without a code):
 *
 *   BETA_CLOSED=true pnpm --filter @klang/web test:e2e beta
 *
 * The code is created from the command line, against the same database as the API.
 */
test.skip(process.env['BETA_CLOSED'] !== 'true', 'only with the closed beta on in the API');

function createCode(uses: number): string {
  const output = execSync(
    `pnpm --silent --filter @klang/api beta create 1 --uses ${String(uses)}`,
    {
      encoding: 'utf8',
    },
  );
  const code = output.trim().split('\n').at(-1) ?? '';
  expect(code).toMatch(/^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
  return code;
}

test("without a code you can't get in; with a valid one, you can", async ({ page }) => {
  await page.goto('/');
  const enter = page.getByRole('button', { name: 'Entrar sin registrarme' });
  await expect(page.getByLabel('Código de invitación')).toBeVisible();
  await expect(enter).toBeDisabled();

  await page.getByLabel('Código de invitación').fill('ABCDE-FGHJK');
  await enter.click();
  await expect(page.getByText('Ese código no vale')).toBeVisible();

  await page.getByLabel('Código de invitación').fill(createCode(1));
  await enter.click();
  await expect(page.getByRole('heading', { level: 1, name: 'Amigos' })).toBeVisible();
});

test('the invite link brings the code to the sign-up', async ({ page }) => {
  const code = createCode(1);
  await page.goto(`/auth/register?code=${code}`);
  await expect(page.getByLabel('Código de invitación')).toHaveValue(code);
});
