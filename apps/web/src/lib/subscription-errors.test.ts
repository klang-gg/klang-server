import { ErrorCode } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { ApiRequestError } from './api.js';
import { manageErrorKey } from './subscription.js';

function refused(details: unknown, code: ErrorCode = ErrorCode.SUBSCRIPTION_CHANGE_NOT_ALLOWED) {
  return new ApiRequestError({ code, message: 'refused', details }, 409);
}

describe('why a plan change did not go through (0.0.29, with Stripe)', () => {
  it('says each reason the API gives', () => {
    expect(manageErrorKey(refused({ reason: 'previousProvider' }))).toBe(
      'manage.errors.previousProvider',
    );
    expect(manageErrorKey(refused({ reason: 'paymentFailed' }))).toBe(
      'manage.errors.paymentFailed',
    );
    expect(manageErrorKey(refused({ reason: 'withPass' }))).toBe('manage.errors.withPass');
  });

  it('the provider failing, without naming it; an unknown reason, the general one', () => {
    expect(manageErrorKey(refused({ stripe: 'api_error' }, ErrorCode.BILLING_PROVIDER_ERROR))).toBe(
      'manage.errors.billing',
    );
    // Polar's sandbox said it; Stripe never does.
    expect(manageErrorKey(refused({ reason: 'otherCurrency' }))).toBe('manage.errors.other');
    expect(manageErrorKey(new Error('offline'))).toBe('manage.errors.other');
  });
});
