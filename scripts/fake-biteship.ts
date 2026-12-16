import { parseArgs } from "node:util";
import { startFakeBiteship } from "./fake-biteship-lib.js";

/**
 * Local Biteship stand-in. Run the API with BITESHIP_BASE_URL=http://127.0.0.1:<port> and
 * SHIPPING_SANDBOX_CHECKOUT=true, connect any key, then:
 *   curl -X POST localhost:9030/_fake/config -d '{"url":"<webhook url>","secret":"<secret>"}'
 *   curl -X POST localhost:9030/_fake/status -d '{"status":"picked"}'   # the latest order
 */
const { values } = parseArgs({
  options: { port: { type: "string", default: process.env.FAKE_BITESHIP_PORT ?? "9030" } },
});
const fake = await startFakeBiteship(Number(values.port));
console.log(`fake Biteship on ${fake.url}`);
