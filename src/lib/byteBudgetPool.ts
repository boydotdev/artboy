// Small exact-shape typed-array pool with a hard aggregate byte budget.
//
// Image-processing scratch buffers are useful to reuse, but scan dimensions
// vary slightly from page to page. A per-dimension pool without a global cap
// therefore grows with every imported scan and can make Safari evict the tab.
export class ByteBudgetPool {
  private readonly entries = new Map<string, ArrayBufferView[]>();
  private pooledBytes = 0;

  constructor(
    readonly budgetBytes: number,
    private readonly maxPerKey: number,
  ) {}

  get bytes(): number {
    return this.pooledBytes;
  }

  take<T extends ArrayBufferView>(key: string): T | undefined {
    const list = this.entries.get(key);
    const value = list?.pop() as T | undefined;
    if (!value) return undefined;
    this.pooledBytes -= value.byteLength;
    if (!list!.length) this.entries.delete(key);
    return value;
  }

  put(key: string, value: ArrayBufferView): void {
    if (value.byteLength > this.budgetBytes) return;
    let list = this.entries.get(key);
    if (list && list.length >= this.maxPerKey) return;

    while (this.pooledBytes + value.byteLength > this.budgetBytes) {
      const oldest = this.entries.entries().next().value as [string, ArrayBufferView[]] | undefined;
      if (!oldest) break;
      const [oldestKey, oldestList] = oldest;
      const dropped = oldestList.shift();
      if (dropped) this.pooledBytes -= dropped.byteLength;
      if (!oldestList.length) this.entries.delete(oldestKey);
    }

    list = this.entries.get(key);
    if (!list) {
      list = [];
      this.entries.set(key, list);
    } else {
      // Refresh this dimension's recency for cross-dimension eviction.
      this.entries.delete(key);
      this.entries.set(key, list);
    }
    list.push(value);
    this.pooledBytes += value.byteLength;
  }

  clear(): void {
    this.entries.clear();
    this.pooledBytes = 0;
  }
}
