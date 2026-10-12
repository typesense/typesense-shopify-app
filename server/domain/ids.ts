import { z } from "zod";

export const SHOP_DOMAIN_PATTERN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export const ShopDomain = z.string().regex(SHOP_DOMAIN_PATTERN).brand("ShopDomain");
export type ShopDomain = z.infer<typeof ShopDomain>;

export const NumericId = z
  .string()
  .regex(/^[0-9]+$/)
  .brand("NumericId");
export type NumericId = z.infer<typeof NumericId>;

export const Gid = z.string().regex(/^gid:\/\/shopify\/[A-Za-z][A-Za-z0-9]*\/[0-9]+(\?.*)?$/);
export type Gid = z.infer<typeof Gid>;

const gidPattern = /^gid:\/\/shopify\/([A-Za-z][A-Za-z0-9]*)\/([0-9]+)(?:\?.*)?$/;

export const gidToId = (gid: string): NumericId => {
  const id = gidPattern.exec(gid)?.[2];
  if (id === undefined) {
    throw new Error(`not a shopify gid: ${gid}`);
  }
  return NumericId.parse(id);
};

export const gidKind = (gid: string): string | null => {
  const match = gidPattern.exec(gid);
  return match === null ? null : (match[1] ?? null);
};

export const idToGid = (kind: string, id: string): string => `gid://shopify/${kind}/${id}`;

export const isGid = (value: string): boolean => gidPattern.test(value);
