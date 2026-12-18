"use client";

import { useEffect, useState } from "react";
import type { ScreenPreview } from "@darpan/shared";
import { Film, ImageIcon, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api-client";
import { cn } from "@/lib/utils";

/** "2026-12-21T18:00" in the browser's time (India time at head office), for <input type="datetime-local">. */
function localInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function at(daysAhead: number, hour: number, minute = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  d.setHours(hour, minute, 0, 0);
  return localInput(d);
}

function seconds(total: number): string {
  if (total < 60) return `${total} s`;
  const m = Math.floor(total / 60);
  return total % 60 ? `${m} min ${total % 60} s` : `${m} min`;
}

const STATE_TEXT: Record<ScreenPreview["state"], string> = {
  BROADCAST: "Broadcast",
  OFF: "Screen off",
  PLAYLIST: "Playing",
  DEFAULT_SLIDE: "Default slide",
  NOTHING: "Nothing to show",
};

/**
 * Pick a time and see what this screen will show then, from today's playlists, time slots,
 * display hours, ad dates and any running broadcast. `version` changes whenever the screen's
 * settings do, so the answer follows them.
 */
export function PreviewCard({
  screenId,
  version,
}: {
  screenId: string;
  version: string;
}) {
  const [when, setWhen] = useState(() => localInput(new Date()));
  // The answer is kept with the question it answers, so a newer question shows as loading.
  const key = `${screenId}|${when}|${version}`;
  const [result, setResult] = useState<{
    key: string;
    preview?: ScreenPreview;
    error?: string;
  } | null>(null);

  useEffect(() => {
    const date = new Date(when);
    if (Number.isNaN(date.getTime())) return;
    let cancelled = false;
    apiFetch<ScreenPreview>(
      `/api/screens/${screenId}/preview?at=${encodeURIComponent(date.toISOString())}`,
    )
      .then((preview) => !cancelled && setResult({ key, preview }))
      .catch((e: Error) => !cancelled && setResult({ key, error: e.message }));
    return () => {
      cancelled = true;
    };
  }, [key, screenId, when]);

  const loading = result?.key !== key;
  const preview = result?.preview ?? null;
  const error = result?.error ?? null;

  const picks: [string, string][] = [
    ["Now", localInput(new Date())],
    ["Today 6 pm", at(0, 18)],
    ["Tomorrow 10:30 am", at(1, 10, 30)],
  ];

  return (
    <section className="rounded-xl border bg-card">
      <div className="border-b px-4 py-3 sm:px-5">
        <h2 className="font-heading text-lg font-semibold tracking-tight">
          What it shows at a time
        </h2>
        <p className="text-sm text-muted-foreground">
          From the playlists, time slots, display hours and ad dates as they are
          set now.
        </p>
      </div>
      <div className="grid gap-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-end gap-2">
          <div className="grid gap-2">
            <Label htmlFor="preview-at">Time</Label>
            <input
              id="preview-at"
              type="datetime-local"
              value={when}
              onChange={(e) => e.target.value && setWhen(e.target.value)}
              className="h-10 rounded-md border border-input bg-card px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            />
          </div>
          {picks.map(([label, value]) => (
            <Button
              key={label}
              type="button"
              variant="outline"
              className="h-10 px-3"
              onClick={() => setWhen(value)}
            >
              {label}
            </Button>
          ))}
          {loading && (
            <Loader2
              className="mb-3 size-4 animate-spin text-muted-foreground"
              aria-label="Loading"
            />
          )}
        </div>

        {error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : preview ? (
          <div
            className={cn(
              "grid gap-3 transition-opacity",
              loading && "opacity-60",
            )}
            aria-live="polite"
          >
            <p className="text-[15px]">
              <span
                className={cn(
                  "mr-2 rounded px-1.5 py-0.5 text-xs font-medium",
                  preview.state === "PLAYLIST" && "bg-neel text-white",
                  preview.state === "BROADCAST" && "bg-haldi text-ink",
                  (preview.state === "OFF" ||
                    preview.state === "DEFAULT_SLIDE") &&
                    "bg-muted text-foreground",
                  preview.state === "NOTHING" &&
                    "bg-destructive/10 text-destructive",
                )}
              >
                {STATE_TEXT[preview.state]}
              </span>
              {preview.reason}
              {preview.broadcast &&
                ` ${preview.broadcast.title ?? "Untitled"} (${preview.broadcast.kind.toLowerCase()}).`}
            </p>
            {preview.items.length > 0 && (
              <>
                <ol className="grid gap-2">
                  {preview.items.map((i, n) => (
                    <li
                      key={`${i.mediaId}-${n}`}
                      className="flex items-center gap-3"
                    >
                      <span className="w-5 text-right text-sm text-muted-foreground tabular-nums">
                        {n + 1}
                      </span>
                      <span className="grid h-9 w-16 shrink-0 place-items-center overflow-hidden rounded bg-muted">
                        {i.thumbUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element -- served by our API, sized here
                          <img
                            src={i.thumbUrl}
                            alt=""
                            className="h-full w-full object-cover"
                          />
                        ) : i.type === "VIDEO" ? (
                          <Film className="size-4 text-muted-foreground" />
                        ) : (
                          <ImageIcon className="size-4 text-muted-foreground" />
                        )}
                      </span>
                      <span
                        className="min-w-0 flex-1 truncate text-sm"
                        title={i.name}
                      >
                        {i.name}
                      </span>
                      <span className="text-sm text-muted-foreground tabular-nums">
                        {seconds(i.durationSec)}
                      </span>
                    </li>
                  ))}
                </ol>
                {preview.state === "PLAYLIST" && (
                  <p className="text-sm text-muted-foreground">
                    {preview.items.length}{" "}
                    {preview.items.length === 1 ? "item" : "items"}, one round
                    takes {seconds(preview.loopSec)}.
                  </p>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="h-16 animate-pulse rounded-lg bg-muted" />
        )}
      </div>
    </section>
  );
}
