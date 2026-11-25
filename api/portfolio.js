/* Portfolio API (Vercel serverless function).

   Returns the photos the public site shows, from the WEBSITE Backblaze bucket. The admin's
   Portfolio tab manages them (upload, delete, order, main photos); see api/_portfolio.js.
   Photos dropped straight into a category folder in Backblaze still appear within the hour.
   Photos are served web-sized through /api/img. */
import { siteBucket, send } from "./_lib.js";
import { MANIFEST_KEY, MANIFEST_HOURS, publish } from "./_portfolio.js";

export default async function handler(req, res) {
  try {
    const b = siteBucket();
    if (!b) return send(res, 200, { connected: false });
    /* One small file normally; the bucket is only listed when it's missing or over an hour old. */
    let m = await b.getJSON(MANIFEST_KEY).catch(() => null);
    if (!m || !m.galleries || !(m.builtAt > Date.now() - MANIFEST_HOURS * 36e5)) m = (await publish(b)).m;
    /* Cached at Vercel's edge for two minutes, so changes made in the admin show up quickly
       while Backblaze is asked at most about once every two minutes. */
    send(res, 200, m, { "Cache-Control": "public, s-maxage=120, stale-while-revalidate=86400" });
  } catch (e) {
    console.error(e);
    send(res, 200, { connected: false, error: "Couldn't read the website bucket." });
  }
}
