import { clientKeyMode } from "./key-mode.js";

/** What a page needs to open Midtrans Snap in a popup instead of its hosted page. */
export type SnapPopup = {
  provider: "midtrans";
  token: string;
  client_key: string;
  sandbox: boolean;
};

/**
 * The Snap token ends the hosted page's URL (`…/snap/v4/redirection/<token>`), so a stored link
 * plus a Client Key is enough for the popup. Null for any other link or without a key.
 */
export function snapPopupOf(paymentUrl: string | null, clientKey: string | null): SnapPopup | null {
  const token = paymentUrl?.match(/\/snap\/v\d+\/redirection\/([^/?#]+)/)?.[1];
  if (!token || !clientKey) return null;
  return {
    provider: "midtrans",
    token,
    client_key: clientKey,
    sandbox: clientKeyMode(clientKey) === "sandbox",
  };
}
