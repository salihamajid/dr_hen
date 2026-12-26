// What the admin reads when Meta refuses a send. Meta's own JSON goes to the server log;
// on the Farmers page it was a block of code that said "does not exist" for a template
// that was simply still waiting for approval.
const FRIENDLY: Record<number, string> = {
  132001:
    "Not sent. This farmer has not messaged Dr. Hen in the last 24 hours, and Meta has not approved the video message yet. Ask them to send Hi first, or wait for approval.",
  132015: "Not sent. Meta has paused the video message. Check it in WhatsApp Manager.",
  132016: "Not sent. Meta has disabled the video message. Check it in WhatsApp Manager.",
  131037: "Not sent. Meta has not approved the display name of the sending number yet.",
  131042: "Not sent. Meta reports a payment problem. Check the card on the WhatsApp account.",
  133010: "Not sent. The sending number is not connected to WhatsApp.",
  190: "Not sent. The WhatsApp access token no longer works. Create a new one and update it on the server.",
};

/** A short, plain reason for a failed send, falling back to Meta's own sentence for codes not listed. */
export function describeSendError(err: unknown): string {
  const raw = err instanceof Error ? err.message : "";
  const json = raw.indexOf("{");
  if (json === -1) return raw || "WhatsApp send failed";
  try {
    const { error } = JSON.parse(raw.slice(json)) as { error?: { code?: number; message?: string } };
    if (error?.code !== undefined && FRIENDLY[error.code]) return FRIENDLY[error.code];
    if (error?.message) return `Not sent. Meta said: ${error.message}`;
  } catch {
    // Not JSON after all: fall through to the raw text.
  }
  return raw.slice(0, 300);
}
