"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * Changes that reach every branch need a code from the authenticator app (SEC6). The API answers
 * 428 STEP_UP; apiFetch calls askForCode, this box asks, and apiFetch sends the request again with
 * the code. One box for the whole dashboard, so no page has to know which changes need it.
 */
type Ask = (message: string) => Promise<string | null>;
let ask: Ask | null = null;

/** The code the person typed, or null if they cancelled. Falls back to the browser prompt. */
export function askForCode(message: string): Promise<string | null> {
  if (ask) return ask(message);
  return Promise.resolve(window.prompt(message));
}

export function StepUpPrompt() {
  const [message, setMessage] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const resolver = useRef<((v: string | null) => void) | null>(null);

  useEffect(() => {
    ask = (m) =>
      new Promise((resolve) => {
        resolver.current?.(null);
        resolver.current = resolve;
        setCode("");
        setMessage(m);
      });
    return () => {
      ask = null;
    };
  }, []);

  const finish = (value: string | null) => {
    resolver.current?.(value);
    resolver.current = null;
    setMessage(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const c = code.replace(/\s/g, "");
    if (c) finish(c);
  };

  return (
    <Dialog open={message !== null} onOpenChange={(o) => !o && finish(null)}>
      <DialogContent className="gap-5 p-6 sm:max-w-md">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-haldi/20 text-[#8a5a00]">
            <ShieldCheck className="size-5" aria-hidden />
          </span>
          <div className="grid gap-1.5">
            <DialogTitle>Confirm with your app</DialogTitle>
            <DialogDescription>{message}</DialogDescription>
          </div>
        </div>
        <form onSubmit={submit} className="grid gap-4">
          <div className="grid gap-2">
            <Label htmlFor="step-up-code">Code from your authenticator app</Label>
            <Input
              id="step-up-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              placeholder="123 456"
              className="h-11 text-lg tracking-widest tabular-nums"
            />
            <p className="text-sm text-muted-foreground">A recovery code works too. Each code works once.</p>
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => finish(null)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!code.trim()}>
              Confirm and go ahead
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
