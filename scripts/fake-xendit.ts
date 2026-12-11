import { parseArgs } from "node:util";
import { createFakeXendit } from "./fake-xendit-lib.js";

/**
 * Local Xendit stand-in for e2e. Run the API with XENDIT_BASE_URL=http://localhost:<port>.
 * The webhook URL and callback token can also be set later with POST /_fake/config.
 *   pnpm dev:fake-xendit -- --port 9020 --webhook-url <url> --callback-token <token>
 */
const { values } = parseArgs({
  options: {
    port: { type: "string", default: process.env.FAKE_XENDIT_PORT ?? "9020" },
    "webhook-url": { type: "string" },
    "callback-token": { type: "string" },
  },
});
const port = Number(values.port);
createFakeXendit({
  webhookUrl: values["webhook-url"],
  callbackToken: values["callback-token"],
}).listen(port, () => {
  console.log(`fake Xendit on http://localhost:${port}`);
});
