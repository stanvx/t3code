import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { AudioLinesIcon, MicIcon, MicOffIcon, PhoneOffIcon } from "lucide-react";

import { useNowSecond } from "../../hooks/useNowSecond";
import {
  coordinatorCallAtom,
  endCoordinatorCall,
  setCoordinatorCallMuted,
} from "../../state/coordinatorCall";
import { Button } from "../ui/button";

const elapsed = (startedAt: number, now: number) => {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

function CallTimer({ startedAt }: { readonly startedAt: number }) {
  const now = useNowSecond();
  return (
    <span className="ms-auto tabular-nums text-muted-foreground text-xs">
      {elapsed(startedAt, now)}
    </span>
  );
}

/** The Coordinator row while a call is live: last caption, Mute and End. */
export function CoordinatorCallCard() {
  const gt = useGT();
  const call = useAtomValue(coordinatorCallAtom);
  if (call.status === "idle") return null;
  return (
    <div
      role="group"
      aria-label={gt("Call with the coordinator")}
      className="flex flex-col gap-2 px-(--sidebar-row-content-inset) pb-2"
    >
      <span className="flex items-center gap-1.5 text-xs">
        <AudioLinesIcon aria-hidden className="size-3.5 text-primary" />
        <span className="font-medium">
          {call.status === "connecting" ? <T>Connecting…</T> : <T>On a call</T>}
        </span>
        {call.startedAt === null ? null : <CallTimer startedAt={call.startedAt} />}
      </span>
      <p aria-live="polite" className="line-clamp-3 text-xs leading-snug">
        {call.thinking ? (
          <span className="text-muted-foreground">
            <T>Checking with the coordinator…</T>
          </span>
        ) : call.caption === null ? (
          <span className="text-muted-foreground">
            <T>Ask what needs you, or tell a thread what to do.</T>
          </span>
        ) : call.caption.speaker === "you" ? (
          <span className="text-muted-foreground">
            {gt("You: {text}", { text: call.caption.text })}
          </span>
        ) : (
          call.caption.text
        )}
      </p>
      <span className="flex gap-1.5">
        <Button
          size="xs"
          variant="secondary"
          className="flex-1"
          aria-pressed={call.muted}
          disabled={call.status !== "live"}
          onClick={() => setCoordinatorCallMuted(!call.muted)}
        >
          {call.muted ? <MicOffIcon aria-hidden /> : <MicIcon aria-hidden />}
          {call.muted ? <T>Unmute</T> : <T>Mute</T>}
        </Button>
        <Button size="xs" variant="destructive" className="flex-1" onClick={endCoordinatorCall}>
          <PhoneOffIcon aria-hidden />
          <T>End</T>
        </Button>
      </span>
    </div>
  );
}
