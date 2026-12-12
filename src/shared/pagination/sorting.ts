import { z } from "zod";

/**
 * A column sort a list was asked for. Only what the endpoint lists in its own
 * `allowed` map is ever sorted on; anything else falls back to its usual order.
 */
export const sortQuerySchema = z.object({
  sortBy: z.string().max(40).optional(),
  sortDir: z.enum(["asc", "desc"]).optional(),
});
export type SortQuery = z.infer<typeof sortQuerySchema>;

type Dir = "asc" | "desc";

/**
 * The orderBy for a list: the asked-for column first (when the endpoint allows
 * it), then the list's own order, which also keeps equal rows in a stable order
 * from page to page.
 */
export function orderByOf<O>(query: SortQuery, allowed: Record<string, (dir: Dir) => O>, fallback: O[]): O[] {
  const pick = query.sortBy && Object.hasOwn(allowed, query.sortBy) ? allowed[query.sortBy] : undefined;
  return pick ? [pick(query.sortDir ?? "asc"), ...fallback] : fallback;
}
