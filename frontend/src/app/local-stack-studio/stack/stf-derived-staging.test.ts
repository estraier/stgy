import { StfDerivedStripeStaging } from "./stf-derived-staging";

describe("STF bounded derived intermediate staging", () => {
  const stripe = (count: number) => ({
    fineGroups: new Float32Array(count * 3),
    coarseGroups: new Float32Array(count * 3),
  });

  test("keeps up to the budget in RAM and allows subsequent scratch-storage fallback", () => {
    const first = stripe(5); // 60 + 60 bytes
    const second = stripe(6); // 72 + 72 bytes
    const staging = new StfDerivedStripeStaging(140);
    expect(staging.put(0, first)).toBe(true);
    expect(staging.size).toBe(1);
    expect(staging.bytes).toBe(120);
    expect(staging.put(1, second)).toBe(false);
    expect(staging.size).toBe(1);
    expect(staging.take(1)).toBeNull();
    expect(staging.take(0)).toBe(first);
    expect(staging.bytes).toBe(0);
    expect(staging.put(1, second)).toBe(false); // one stripe exceeds limit
    staging.clear();
    expect(staging.size).toBe(0);
  });

  test("takes unmodified input buffers exactly once for zero-copy Worker transfer", () => {
    const staging = new StfDerivedStripeStaging(4096);
    const data = stripe(4);
    data.fineGroups[0] = 7.125;
    expect(staging.put(4, data)).toBe(true);
    expect(() => staging.put(4, stripe(4))).toThrow();
    const returned = staging.take(4)!;
    expect(returned.fineGroups).toBe(data.fineGroups);
    expect(returned.coarseGroups).toBe(data.coarseGroups);
    expect(returned.fineGroups[0]).toBe(7.125);
    expect(staging.take(4)).toBeNull();
    expect(() => new StfDerivedStripeStaging(-1)).toThrow();
  });
});
