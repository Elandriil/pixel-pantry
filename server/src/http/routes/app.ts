import { Hono } from "hono";
import type { AppInfo } from "../../types";
import type { Deps } from "../deps";
import { HttpError } from "../errors";

/** The TV app this build carries, for the TV's self-update. */
export function appRoutes(deps: Deps): Hono {
  const r = new Hono();
  const carried = () => {
    if (!deps.tvApp) throw new HttpError(404, "This server carries no TV app");
    return deps.tvApp;
  };

  r.get("/app", (c) => {
    const { versionCode, versionName, size, sha256 } = carried();
    const info: AppInfo = { versionCode, versionName, size, sha256, url: "/api/app/apk" };
    return c.json(info);
  });

  r.get("/app/apk", (c) => {
    const { blob, size } = carried();
    return new Response(blob, {
      headers: { "Content-Type": "application/vnd.android.package-archive", "Content-Length": String(size) },
    });
  });

  return r;
}
