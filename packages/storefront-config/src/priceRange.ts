export interface PriceBucket {
  readonly key: string;
  readonly from: number;
  readonly to: number | null;
  readonly label: string;
}

const bounds: ReadonlyArray<readonly [number, number | null]> = [
  [0, 10],
  [10, 25],
  [25, 50],
  [50, 75],
  [75, 100],
  [100, 150],
  [150, 200],
  [200, 300],
  [300, 500],
  [500, 1000],
  [1000, null],
];

export const PRICE_BUCKETS: ReadonlyArray<PriceBucket> = bounds.map(([from, to]) => ({
  key: to === null ? `${from}:` : `${from}:${to}`,
  from,
  to,
  label: to === null ? `${from}+` : `${from} - ${to}`,
}));

// lower bound inclusive, upper bound exclusive
export const priceBucketFor = (price: number): PriceBucket => {
  const value = Number.isFinite(price) && price > 0 ? price : 0;
  const bucket = PRICE_BUCKETS.find((b) => value >= b.from && (b.to === null || value < b.to));
  // unreachable, the last bucket is open ended
  if (bucket === undefined) {
    throw new Error(`no price bucket for ${price}`);
  }
  return bucket;
};
