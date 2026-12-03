import { createHash, timingSafeEqual } from "node:crypto";

export function secretEquals(left: string, right: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(left).digest(),
    createHash("sha256").update(right).digest()
  );
}
