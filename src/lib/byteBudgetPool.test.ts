import { describe, expect, it } from 'vitest';
import { ByteBudgetPool } from './byteBudgetPool';

describe('ByteBudgetPool', () => {
  it('evicts older dimensions instead of growing past its byte budget', () => {
    const pool = new ByteBudgetPool(10, 2);
    const first = new Uint8Array(6);
    const second = new Uint8Array(6);

    pool.put('u8:6:first-shape', first);
    pool.put('u8:6:second-shape', second);

    expect(pool.bytes).toBe(6);
    expect(pool.take('u8:6:first-shape')).toBeUndefined();
    expect(pool.take('u8:6:second-shape')).toBe(second);
    expect(pool.bytes).toBe(0);
  });

  it('does not retain a single buffer larger than the whole budget', () => {
    const pool = new ByteBudgetPool(8, 2);
    pool.put('i32:3', new Int32Array(3));
    expect(pool.bytes).toBe(0);
  });

  it('caps buffers retained for one exact shape', () => {
    const pool = new ByteBudgetPool(20, 2);
    const first = new Uint8Array(4);
    const second = new Uint8Array(4);
    const third = new Uint8Array(4);

    pool.put('u8:4', first);
    pool.put('u8:4', second);
    pool.put('u8:4', third);

    expect(pool.bytes).toBe(8);
    expect(pool.take('u8:4')).toBe(second);
    expect(pool.take('u8:4')).toBe(first);
    expect(pool.take('u8:4')).toBeUndefined();
  });
});
