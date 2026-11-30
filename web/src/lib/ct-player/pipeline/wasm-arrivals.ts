/** Match output pictures to submitted access units only when their PTS is unambiguous. */
export class WasmArrivals {
  private readonly entries = new Map<number, { seq: number; at: number } | null>();
  private static readonly MAX_ENTRIES = 512;

  remember(seq: number, pts: number | undefined, at: number): void {
    if (pts === undefined || !Number.isFinite(pts)) return;
    // Duplicate timestamps cannot identify individual decoded pictures, even
    // when the decoder later emits them in a different order.
    if (this.entries.has(pts)) this.entries.set(pts, null);
    else this.entries.set(pts, { seq, at });
    while (this.entries.size > WasmArrivals.MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  take(pts: number | undefined): number | undefined {
    if (pts === undefined) return undefined;
    const entry = this.entries.get(pts);
    // Keep an ambiguous timestamp marked until it is evicted or reset.
    if (!entry) return undefined;
    this.entries.delete(pts);
    return entry.at;
  }

  discard(seq: number): void {
    for (const [pts, entry] of this.entries) {
      if (entry?.seq === seq) this.entries.delete(pts);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
