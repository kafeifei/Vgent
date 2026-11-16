import { Shimmer } from "@/components/ai-elements/shimmer";
import type { EngineRetry } from "@/lib/engineRetry";
import { ticking, useNow } from "./WorktreeSetup";

/**
 * 重试: the engine could not get an answer out of the model and is asking
 * again. Without this the turn says 「思考中…」 for as long as the engine keeps
 * trying — minutes, with a model that is not being asked anything. It says
 * which try this is, how long nothing has come, and why, in the engine's words;
 * waiting or 停止 is the reader's call.
 */
export function RetryNotice({ retry }: { retry: EngineRetry }) {
  const now = useNow(true);
  const since = Date.parse(retry.since);
  return (
    <div className="flex flex-col gap-2xs px-chat-inset text-sm" aria-live="polite">
      <div className="text-fg-muted">
        <Shimmer>{`请求模型失败，正在重试（第 ${retry.attempt} 次）…`}</Shimmer>
      </div>
      <p className="m-0 whitespace-pre-wrap break-words text-fg-faint text-xs">
        {Number.isNaN(since) ? "" : `已等待 ${ticking(now - since)} · `}
        {retry.reason ?? "引擎没有给出原因"}
        {" · 可以继续等，也可以点停止"}
      </p>
    </div>
  );
}
