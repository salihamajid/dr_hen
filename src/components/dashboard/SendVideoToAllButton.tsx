"use client";

import { useState } from "react";
import { Loader2, Send } from "lucide-react";

/** One click: sends the Dr. Hen intro video to every farmer in the list. */
export function SendVideoToAllButton({ farmerCount }: { farmerCount: number }) {
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function sendToAll() {
    if (!window.confirm(`Send the intro video to all ${farmerCount} farmers now? Numbers that look made up are skipped.`)) return;
    setSending(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch("/api/whatsapp/send-video-all", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error ?? "Failed to start");
      const notes = [
        body.skipped > 0 && `${body.skipped} skipped — number looks invalid or made up`,
        body.duplicates > 0 && `${body.duplicates} duplicate number${body.duplicates === 1 ? "" : "s"}`,
      ].filter(Boolean);
      const skippedNote = notes.length ? ` (${notes.join(", ")})` : "";
      if (body.failed > 0) {
        setError(`${body.sent} sent, ${body.failed} failed${skippedNote}. ${body.firstError ?? ""}`);
      } else {
        setResult(`Sent to all ${body.sent} farmers${skippedNote}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        onClick={sendToAll}
        disabled={sending || farmerCount === 0}
        className="flex shrink-0 items-center gap-1.5 rounded-lg bg-brand-green px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
      >
        {sending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Send className="h-4 w-4" aria-hidden />}
        Send video to everyone
      </button>
      {result && <span className="max-w-[320px] text-right text-[11px] leading-tight text-green-700">{result}</span>}
      {error && <span className="max-w-[320px] text-right text-[11px] leading-tight text-red-600">{error}</span>}
    </div>
  );
}
