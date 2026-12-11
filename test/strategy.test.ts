// Self-tests for the pure strategy helpers. Run: node --test test/strategy.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceOf, exitDecision, entryScore, CONFIG } from '../strategy.ts';

test('priceOf handles malformed reserves', () => {
  assert.equal(priceOf(0n, 100n), 0);
  assert.equal(priceOf(100n, 0n), 0);
  assert.ok(priceOf(30_000_000_000n, 1_073_000_000_000_000n) > 0);
});

test('exitDecision: stop loss, take profit, trailing, time, hold', () => {
  const base = { entryValue: 0.2, peakValue: 0.2, heldSlots: 10, idleSlots: 0, probe: false };
  assert.equal(exitDecision({ ...base, value: 0.17 }), 'stop'); // -15%
  assert.equal(exitDecision({ ...base, value: 0.28 }), 'take'); // +40%
  assert.equal(exitDecision({ ...base, value: 0.235, peakValue: 0.27 }), 'trail');
  assert.equal(exitDecision({ ...base, value: 0.2, heldSlots: CONFIG.maxHoldSlots + 1 }), 'time');
  assert.equal(exitDecision({ ...base, value: 0.205 }), null);
  assert.equal(exitDecision({ ...base, value: 0, peakValue: 0 }), null); // no mark yet
});

test('entryScore rewards proven demand and rejects thin/ruggy tapes', () => {
  const good = {
    ageSlots: 600, realReserveSol: 25, uniqueBuyers: 80, buys: 120, sells: 8,
    recentBuyShare: 0.78, recentNetSol: 2.5, runup: 2.4, largestBuyShare: 0.2,
    creatorSold: false, secondsSinceLastTradeSlots: 5,
  };
  assert.ok(entryScore(good) > 0);
  assert.equal(entryScore({ ...good, uniqueBuyers: 3 }), -1);
  assert.equal(entryScore({ ...good, realReserveSol: 2 }), -1);
  assert.equal(entryScore({ ...good, recentBuyShare: 0.3 }), -1);
  assert.equal(entryScore({ ...good, creatorSold: true }), -1);
  assert.equal(entryScore({ ...good, runup: 9 }), -1);
});
