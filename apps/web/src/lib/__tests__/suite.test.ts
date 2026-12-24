import { expect, it } from 'vitest';
import { MLS_SUITE_ID } from '@chatforge/crypto/mls';
import { MLS_SUITE } from '@chatforge/types';

it('the suite KeyPackages are filed under on the server is the one they are made in', () => {
  expect(MLS_SUITE).toBe(MLS_SUITE_ID);
});
