import { Hono } from "hono";
import { listUpvotes } from "../services/upvotes.js";
import type { Bindings } from "../types.js";

export const upvoteRoutes = new Hono<{ Bindings: Bindings }>();

upvoteRoutes.get("/", async c => {
  const page = parseInt(c.req.query("page") || "1", 10);
  const sort = c.req.query("sort");
  const fresh = c.req.query("fresh") === "1";
  if (fresh) {
    c.header("Cache-Control", "no-store");
  } else if (c.env.READ_AUTH_REQUIRED !== "true") {
    c.header("Cache-Control", "private, max-age=15, stale-while-revalidate=120");
  }
  return c.json({ data: await listUpvotes({ page, sort }) });
});
