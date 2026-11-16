import { Chat } from "@ai-sdk/react";
import { DefaultChatTransport, isToolUIPart, type FileUIPart, type UIMessage, type UIMessageChunk } from "ai";
import { ApiError, TURN_START_CANCELLED, api, authHeaders, reportUnauthorized } from "./api";
import { shouldSendAutomatically } from "./autoSend";
import { chatRequestBody, stillOpen } from "./chatRequest";
import { replayAtOnce } from "./replayAtOnce";
import { bindRetryBoard, createRetryBoard, readRetry, RETRY_PART_TYPE } from "./engineRetry";
import type { ChatRequestBody, ThreadRecord, ThreadStatus, ThreadSummary, TurnAnswers } from "./types";
import { LIVE_STATUSES } from "./types";

/**
 * How often a streaming chat may re-render, for every `useChat` on a shared
 * `Chat`. Unthrottled, each chunk is its own synchronous commit; a replay on
 * opening a running task delivers hundreds in one go, and React gives up past
 * fifty nested updates (error 185).
 */
export const CHAT_THROTTLE_MS = 50;

const isLive = (status: ThreadStatus): boolean => (LIVE_STATUSES as readonly string[]).includes(status);

/**
 * The AI SDK's transport turns a non-OK chat response into an `APICallError`
 * whose `message` is the raw response body — for our `{ error: { code,
 * message } }` envelope (e.g. 503 `engine_unavailable`), that is the JSON
 * text itself. Unwrap it so the toast and the log's error bar show the
 * server's Chinese message instead of raw JSON.
 */
export function transportErrorText(message: string): string {
  try {
    const body = JSON.parse(message) as { error?: { message?: string } };
    if (typeof body.error?.message === "string") return body.error.message;
  } catch {
    // Not JSON — a network failure, abort, etc. Keep the original message.
  }
  return message;
}

/**
 * The code of the server's refusal a transport error carries, read from the
 * same envelope as `transportErrorText` reads the message from.
 */
function transportErrorCode(message: string): string | undefined {
  try {
    const body = JSON.parse(message) as { error?: { code?: string } };
    return typeof body.error?.code === "string" ? body.error.code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The 409 for answers the server had no use for: the turn they were given to is
 * not the open one any more — another window answered first, or it was stopped.
 */
const CONTINUATION_STALE = "continuation_stale";

/** The remote gateway's 502 for a host whose server is away (`remote/gateway.ts`). */
const REMOTE_UPSTREAM = "remote_upstream";

/**
 * Refusals that say the record is not where this client thought it was: the
 * turn moved on, or is running on someone else's answer. Not worth a word when
 * it is the automatic re-send they turn down — the record is what gets shown.
 */
const MOVED_ON: readonly (string | undefined)[] = [CONTINUATION_STALE, "thread_running"];

/**
 * An answer to an approval card or a question card that the server does not
 * have: its request failed before a turn came of it. Thrown by the transport's
 * `fetch` in place of the failure itself, so the SDK reports it as it reports
 * any failed request and the chat's `onError` knows what was lost.
 *
 * `retry` is for a failure that is the connection's and not the server's
 * answer — nothing reachable, or a gateway speaking for a server that is away:
 * the same answers go out once more when the record can be read again.
 */
export class UndeliveredAnswers extends Error {
  constructor(
    message: string,
    readonly answers: TurnAnswers,
    readonly retry: boolean,
    /** Nothing to tell the user: it was the re-send, and the record had moved on. */
    readonly quiet = false,
  ) {
    super(message);
    this.name = "UndeliveredAnswers";
  }
}

function describeTransportError(error: Error): Error {
  const text = transportErrorText(error.message);
  return text === error.message ? error : new Error(text);
}

/**
 * The 409 the server answers a message with when 停止 got to the turn before it
 * was a run: as an `ApiError` carrying its code, or `undefined` for any other
 * response. Read from a clone, so the SDK can still read the original.
 */
async function startCancellation(response: Response): Promise<ApiError | undefined> {
  if (response.status !== 409) return undefined;
  const body = (await response.clone().json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  if (body?.error?.code !== TURN_START_CANCELLED) return undefined;
  return new ApiError(body.error.message ?? "回合还没开始就被停止了，这条消息没有发出", 409, TURN_START_CANCELLED);
}

/**
 * What the transport throws for a start that 停止 cancelled: an abort, as far as
 * the SDK is concerned. `Chat.makeRequest` takes any error named `AbortError` as
 * the request being stopped — back to `ready`, no `onError` — and returns before
 * it checks `sendAutomaticallyWhen`. A request that failed any other way would
 * be reported, and one that ended any other quiet way (an empty stream) would be
 * followed by that check, which an approval answer or a tool result still
 * satisfies: the SDK would post the continuation again, undoing the stop.
 */
const cancelledStart = (): DOMException => new DOMException("The turn was stopped before it started", "AbortError");

/** `DefaultChatTransport`, with a joined stream's backlog applied in one go — see `replayAtOnce`. */
class JoiningTransport extends DefaultChatTransport<UIMessage> {
  override async reconnectToStream(options: Parameters<DefaultChatTransport<UIMessage>["reconnectToStream"]>[0]): Promise<ReadableStream<UIMessageChunk> | null> {
    const stream = await super.reconnectToStream(options);
    return stream == null ? null : replayAtOnce(stream);
  }
}

/**
 * One official `Chat` per thread id, ported from freecode's `TaskChats`.
 *
 * The server owns exactly one chunk stream per assistant turn, so this registry
 * only has to (a) load the snapshot a turn started from and (b) attach to that
 * stream. Everything else — transport, approvals, tool outputs — stays with
 * `useChat`, which takes the very `Chat` instance held here.
 *
 * There is no rollback: the server has no route for it.
 *
 * Only the task on screen keeps its stream open. The page reaches the server
 * over HTTP/1.1, which allows six connections per host — `/api/state` takes
 * one, and a stream per running task took the rest: with five tasks running,
 * every other request queued behind them and the next task opened stayed on
 * 「加载中…」 forever. A task left while its turn runs lets go of its stream;
 * the run itself lives on the server and is joined again on return.
 */
export class ThreadChats {
  private readonly chats = new Map<string, Chat<UIMessage>>();
  /** Resolves once a chat's persisted history has been loaded into it. */
  private readonly ready = new Map<string, Promise<void>>();
  private readonly resuming = new Set<string>();
  private readonly latest = new Map<string, ThreadSummary>();
  /** `updatedAt` of the record each chat's messages were last loaded from. */
  private readonly hydratedAt = new Map<string, string>();
  /**
   * 发出去了没有: one waiter per in-flight `send`, settled by the chat POST's own
   * response. Only that first response decides — a turn that fails later really
   * did leave the composer.
   */
  private readonly accepting = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  /** The task on screen: the one chat allowed to hold a stream open. */
  private focused: string | null = null;
  /**
   * Chats let go of mid-turn. Their messages stop wherever the stream was cut,
   * so they must not auto-send off that partial state, nor be read as current.
   */
  private readonly detached = new Set<string>();
  /**
   * `updatedAt` at which `GET /stream` last found nothing to join (a 204 — a
   * task waiting on the human has no stream). Asking again at the same
   * `updatedAt` gets the same answer, so a snapshot that changed nothing about
   * the task does not send the chat back to the server.
   */
  private readonly idleAt = new Map<string, string>();
  /** Threads whose resume request just answered 204; read once the resume returns. */
  private readonly noStream = new Set<string>();
  /**
   * Threads left while their resume request was still out. Its answer is about
   * a visit that is over: it is not remembered in `idleAt`, and a task that is
   * back on screen by the time it returns asks again.
   */
  private readonly leftWhileAsking = new Set<string>();
  /**
   * The messages of each chat as they last were with nothing of the human's in
   * them that the server has not seen: the record as loaded, or the end of a
   * stream. Dropped the moment a stream starts writing. It is what a chat goes
   * back to when its answer does not get through and the record cannot be read.
   */
  private readonly settled = new Map<string, UIMessage[]>();
  /** The answers the request now on its way carries, and whether it is the automatic re-send. */
  private readonly posting = new Map<string, { answers: TurnAnswers; again: boolean }>();
  /**
   * Answers the connection lost: sent again, once, when the record is next
   * read and still waits for them. `shown` is what the chat held when they
   * were taken back out of it — see `stillOwed`.
   */
  private readonly unsent = new Map<string, { answers: TurnAnswers; shown: readonly UIMessage[] }>();
  /** Chats whose next request is that re-send. */
  private readonly resending = new Set<string>();
  /**
   * Tasks whose chat holds an answer the human gave on this page — 允许 / 拒绝
   * on a card, a question's choices — that has not gone out yet. It is what
   * lets a chat send by itself (`sendAutomaticallyWhen`): the SDK asks that
   * after every stream that ends, and a message that merely *looks* answered
   * is not a reason to post. A turn another window stopped ends its stream
   * with every call closed, which reads exactly like a step whose answers are
   * all in; sent on, it started the stopped turn again.
   */
  private readonly answeredHere = new Set<string>();
  /** 「一直允许」: per task, what each 允许 not yet taken by the server also puts on the global allowlist. */
  private readonly always = new Map<string, Map<string, string[]>>();
  /** Bumped by `dispose()`; every in-flight promise checks it before writing. */
  private generation = 0;

  constructor(
    private readonly token: string,
    private readonly onError: (error: Error) => void = () => {},
  ) {}

  /** The chat for a thread, created and hydrated on first use. */
  get(threadId: string): Chat<UIMessage> {
    const current = this.chats.get(threadId);
    if (current != null) return current;

    const chat = this.build(threadId);
    this.chats.set(threadId, chat);
    const loading = this.load(threadId, chat)
      .catch((error: unknown) => {
        if (this.chats.get(threadId) === chat && error instanceof Error) this.onError(error);
      })
      .finally(() => {
        if (this.ready.get(threadId) === loading) this.ready.delete(threadId);
      });
    this.ready.set(threadId, loading);
    return chat;
  }

  /**
   * The chat of the task on screen, or nothing — unlike `get`, this never
   * creates one. A chat off screen is not following its turn, so what it holds
   * is not what the task is doing now.
   */
  peek(threadId: string): Chat<UIMessage> | undefined {
    return threadId === this.focused ? this.chats.get(threadId) : undefined;
  }

  /**
   * The task now on screen, or none. The one before lets go of its stream; this
   * one joins its turn if it is live, with a fresh history first when it was let
   * go of mid-turn — `whenReady` waits for that, so call this before it.
   */
  focus(threadId: string | null): void {
    if (this.focused === threadId) return;
    const previous = this.focused;
    this.focused = threadId;
    if (previous != null) this.detach(previous);
    const summary = threadId == null ? undefined : this.latest.get(threadId);
    if (summary != null) this.reconcile(summary);
  }

  /**
   * 「一直允许」 on an approval card, or — `entries` left out — a plain 允许 /
   * 拒绝 on it: what the answer to that card also puts on the global allowlist.
   * Called before the SDK is given the answer; the entries then go up in the
   * same request (`withAlways`), so the list and the answer cannot part ways.
   */
  allowAlways(threadId: string, approvalId: string, entries?: readonly string[]): void {
    const cards = this.always.get(threadId) ?? new Map<string, string[]>();
    if (entries != null && entries.length > 0) cards.set(approvalId, [...entries]);
    else cards.delete(approvalId);
    if (cards.size > 0) this.always.set(threadId, cards);
    else this.always.delete(threadId);
  }

  /** A request's answers with their 「一直允许」 entries on: only on a 允许, only for the card they were clicked on. */
  private withAlways(threadId: string, request: ChatRequestBody | undefined): ChatRequestBody | undefined {
    const cards = this.always.get(threadId);
    if (cards == null || request == null || !("answers" in request)) return request;
    const approvals = request.answers.approvals.map((answer) => {
      const always = answer.approved ? cards.get(answer.id) : undefined;
      return always != null ? { ...answer, always } : answer;
    });
    return { answers: { ...request.answers, approvals } };
  }

  /** Awaits the initial history load, so a view never renders a half-filled chat. */
  whenReady(threadId: string): Promise<void> {
    this.get(threadId);
    return this.ready.get(threadId) ?? Promise.resolve();
  }

  private build(threadId: string): Chat<UIMessage> {
    const generation = this.generation;
    const headers = authHeaders(this.token);
    const transport = new JoiningTransport(
      {
        api: `/api/chat/${threadId}`,
        headers,
        prepareReconnectToStreamRequest: ({ id }) => ({ api: `/api/chat/${id}/stream`, headers }),
        // Only what is new goes up — the prompt, or the answers to what the
        // turn stopped on — never the conversation the server already holds.
        prepareSendMessagesRequest: ({ id, messages, body, trigger, messageId }) => {
          const request = this.withAlways(threadId, chatRequestBody(messages));
          // Whatever the human answered here is in this request.
          this.answeredHere.delete(threadId);
          // Kept for the `fetch` right below: which answers are on their way.
          if (request != null && "answers" in request) this.posting.set(threadId, { answers: request.answers, again: this.resending.delete(threadId) });
          else this.posting.delete(threadId);
          return { body: request ?? { ...body, id, messages, trigger, messageId } };
        },
        // The chat routes bypass `api()`, so they report a rejected token here —
        // and this is also where a `send` learns whether the server took the
        // message at all. A GET is the resume, which decides nothing.
        fetch: async (input, init) => {
          const isSend = (init?.method ?? "GET").toUpperCase() === "POST";
          const answering = isSend ? this.posting.get(threadId) : undefined;
          if (isSend) this.posting.delete(threadId);
          let response: Response;
          try {
            response = await fetch(input, init);
          } catch (error) {
            if (isSend) this.settleAccept(threadId, error instanceof Error ? error : new Error(String(error)));
            // An answer that did not reach the server — unless the request was
            // cut on purpose (`chat.stop()`), which is no failure.
            if (answering != null && init?.signal?.aborted !== true && generation === this.generation) throw this.undelivered(threadId, answering);
            throw error;
          }
          if (response.status === 401) reportUnauthorized();
          if (isSend) {
            // 停止 came before the turn was a run: the message did not go out and
            // nothing was written. The sender is told (so the text stays in the
            // box), but it is no error — the SDK is handed an abort, which ends
            // without an error state, an error bar, a toast, or another try.
            const cancelled = await startCancellation(response);
            if (cancelled != null) {
              this.settleAccept(threadId, cancelled);
              throw cancelledStart();
            }
            this.settleAccept(threadId, response.ok ? undefined : new Error(`${response.status}`));
            if (response.ok) {
              // The server has what this chat shows, and its stream now writes
              // the messages: nothing is owed, and nothing older is the truth.
              this.unsent.delete(threadId);
              this.settled.delete(threadId);
              this.always.delete(threadId);
            } else if (answering != null && generation === this.generation) {
              const failure = await this.refusedAnswers(threadId, answering, response);
              if (failure != null) throw failure;
            }
          } else if (response.status === 204) this.noStream.add(threadId);
          // A stream joined writes the messages too.
          else if (response.ok) this.settled.delete(threadId);
          return response;
        },
      },
      // A stream joined mid-turn is self-contained: for a turn that continues
      // the last assistant message the server sends that message's chunks
      // first (`resume-prelude.ts`), so nothing here depends on the copy held.
    );
    const retries = createRetryBoard();
    const chat = new Chat<UIMessage>({
      id: threadId,
      messages: [],
      transport,
      // This belongs on the `Chat`, not on `useChat`: when `useChat` is handed
      // an existing instance it ignores every other `ChatInit` field, so an
      // approval answered in the UI would never be posted back. A chat cut off
      // mid-turn still ends its request, and must not post its partial state.
      sendAutomaticallyWhen: (options) => !this.detached.has(threadId) && this.answeredHere.has(threadId) && shouldSendAutomatically(options),
      // 重试 is said on the stream only; the last word on it wins, and `null` takes it back.
      onData: (part) => {
        if (part.type === RETRY_PART_TYPE) retries.set(readRetry(part.data));
      },
      onError: (error) => {
        retries.set(undefined);
        if (generation !== this.generation) return;
        if (error instanceof UndeliveredAnswers) {
          this.takeBack(threadId, error);
          // Once the SDK has put the chat in its error state — it does that
          // right after this callback returns.
          queueMicrotask(() => this.reread(threadId));
          if (!error.quiet) this.onError(error);
          return;
        }
        // The same wait for the error state as above.
        if (transportErrorCode(error.message) === CONTINUATION_STALE) queueMicrotask(() => this.resync(threadId));
        this.onError(describeTransportError(error));
      },
      // A stream that ran to its end leaves the chat holding what the server
      // wrote: the state to go back to if the next answer does not get through.
      onFinish: ({ messages, isAbort, isDisconnect, isError }) => {
        // However the stream ended, the engine is no longer waiting on anything it told this page about.
        retries.set(undefined);
        if (generation !== this.generation || isAbort || isDisconnect || isError) return;
        if (this.chats.get(threadId)?.messages === messages) this.settled.set(threadId, messages);
      },
    });
    bindRetryBoard(chat, retries);
    // Every way an answer gets into the chat goes through these two — `useChat`
    // hands out the instance's own — so this is where 「answered on this page」
    // is known (see `answeredHere`).
    const approve = chat.addToolApprovalResponse;
    chat.addToolApprovalResponse = (answer) => {
      this.answeredHere.add(threadId);
      return approve(answer);
    };
    const output = chat.addToolOutput;
    chat.addToolOutput = (answer) => {
      this.answeredHere.add(threadId);
      return output(answer);
    };
    return chat;
  }

  /**
   * What the transport throws for answers a dead connection kept from the
   * server: said plainly, and — the first time — owed another try.
   */
  private undelivered(threadId: string, posted: { answers: TurnAnswers; again: boolean }, reason = "连不上服务"): UndeliveredAnswers {
    const retry = !posted.again;
    return new UndeliveredAnswers(`${this.undeliveredSubject(threadId)}：${reason}${retry ? "，恢复后自动重发" : ""}`, posted.answers, retry);
  }

  /** 「回答没有送到」, with the task's name when it is not the one on screen. */
  private undeliveredSubject(threadId: string): string {
    const title = threadId === this.focused ? undefined : this.latest.get(threadId)?.title;
    return title == null ? "回答没有送到" : `「${title}」的回答没有送到`;
  }

  /**
   * A non-OK response to answers, as the error to throw in its place — or
   * nothing, for the one refusal that already has its own handling: a first
   * `continuation_stale`, which the chat's `onError` tells and resyncs on.
   *
   * A 502–504 that is not this server's own refusal is a gateway answering for
   * a server that is away, and is treated like a dead connection. Everything
   * else is the server's answer: said in its words, and not tried again.
   */
  private async refusedAnswers(threadId: string, posted: { answers: TurnAnswers; again: boolean }, response: Response): Promise<UndeliveredAnswers | undefined> {
    const body = (await response.clone().json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    const code = body?.error?.code;
    const reason = body?.error?.message ?? `${response.status}`;
    const away = response.status >= 502 && response.status <= 504 && (code == null || code === REMOTE_UPSTREAM);
    if (away) return this.undelivered(threadId, posted, reason);
    if (posted.again && MOVED_ON.includes(code)) return new UndeliveredAnswers(reason, posted.answers, false, true);
    if (code === CONTINUATION_STALE) return undefined;
    return new UndeliveredAnswers(`${this.undeliveredSubject(threadId)}：${reason}`, posted.answers, false);
  }

  /**
   * The answers did not get through, so the chat stops showing them: back to
   * the messages it held before the human answered, at once — the record may
   * not be readable right now — and marked to be read again. Answers the
   * connection lost are kept for one more try; a refusal owes nothing.
   */
  private takeBack(threadId: string, failure: UndeliveredAnswers): void {
    const chat = this.chats.get(threadId);
    const settled = this.settled.get(threadId);
    const answered = failure.answers.messageId;
    if (chat != null && settled != null && settled.at(-1)?.id === answered && chat.messages.at(-1)?.id === answered) {
      chat.messages = settled;
      // The setter copies; keep the copy the chat now holds.
      this.settled.set(threadId, chat.messages);
    }
    // As in `resync`: a waiting task was told 204 for the `updatedAt` it still has here.
    this.idleAt.delete(threadId);
    if (failure.retry && chat != null) {
      // `reconcile` sends the chat to `reread` for as long as this stands.
      this.unsent.set(threadId, { answers: failure.answers, shown: chat.messages });
    } else {
      this.unsent.delete(threadId);
      // The card is back up; whatever is clicked on it next says for itself what it allows.
      this.always.delete(threadId);
      // Should the read that follows not come off, the next attach must not take the chat for current.
      this.hydratedAt.delete(threadId);
    }
  }

  /**
   * Whether the answers a chat is owed a re-send of are still the human's last
   * word on it. Anything the chat has taken in since — a card answered again
   * and waiting on another, a prompt tried — is what they want now, and the
   * lost answers are dropped rather than sent over it.
   */
  private stillOwed(threadId: string, chat: Chat<UIMessage>): boolean {
    const owed = this.unsent.get(threadId);
    if (owed == null) return false;
    if (chat.messages === owed.shown) return true;
    this.unsent.delete(threadId);
    return false;
  }

  /**
   * Reads the record into a chat whose answer did not get through — on screen
   * or not, since the failure is told either way — then sends the answer again
   * if one is owed and the record still waits for it, and otherwise hands the
   * chat back to `reconcile`.
   *
   * Quiet when the record cannot be read: the failure has been said, and the
   * next snapshot or `reconnected()` reads again. Parked in `ready` like every
   * other load, so none of them races it; a chat with a request of its own in
   * flight is left to that request.
   */
  private reread(threadId: string): void {
    const chat = this.chats.get(threadId);
    if (chat == null || this.ready.has(threadId) || this.resuming.has(threadId)) return;
    const busy = (): boolean => chat.status === "submitted" || chat.status === "streaming" || this.resuming.has(threadId);
    if (busy()) return;
    const generation = this.generation;
    const current = (): boolean => generation === this.generation && this.chats.get(threadId) === chat;
    const owed = this.unsent.has(threadId);
    /** Whether the chat is free for `reconcile` again: read (or left as the human has it), with no request going out. */
    let free = false;
    const pending = (owed && !this.stillOwed(threadId, chat) ? Promise.resolve(undefined) : this.history(threadId))
      .then(async (record) => {
        if (!current() || busy()) return;
        // Answered again while the record was on its way, or before: theirs stands, unread over.
        if (record == null || (owed && !this.stillOwed(threadId, chat))) {
          free = true;
          return;
        }
        if (chat.status === "error") chat.clearError();
        this.hydrate(threadId, chat, record);
        free = !(await this.resend(threadId, chat));
      })
      // The record could not be read: the failure has been said, and it is read when the server
      // is back. A task that is gone is not coming back, and nothing is owed to it.
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 404) this.unsent.delete(threadId);
      })
      .finally(() => {
        if (this.ready.get(threadId) === pending) this.ready.delete(threadId);
      });
    // Parked until the re-send is on its way, so no snapshot's resume slips in between the read and the request.
    this.ready.set(threadId, pending);
    void pending.then(() => {
      const summary = this.latest.get(threadId);
      if (free && summary != null && current()) this.reconcile(summary);
    });
  }

  /**
   * Gives a freshly read chat the answers the connection lost, through the
   * SDK's own calls — which post them, as they did the first time. Only what
   * the record still waits for: an approval whose card is no longer up means
   * the task has moved on, and then nothing is sent and nothing said. Whatever
   * happens to this request, there is no other: the answers are forgotten here.
   *
   * Returns whether a request is going out, so the caller leaves the chat alone.
   */
  private async resend(threadId: string, chat: Chat<UIMessage>): Promise<boolean> {
    const owed = this.unsent.get(threadId);
    if (owed == null) return false;
    this.unsent.delete(threadId);
    const open = stillOpen(chat.messages.at(-1), owed.answers);
    if (open == null) {
      this.always.delete(threadId);
      return false;
    }
    this.resending.add(threadId);
    for (const { always: _entries, ...approval } of open.approvals) await chat.addToolApprovalResponse(approval);
    for (const { tool, ...output } of open.outputs) {
      // `tool` only types the call; the SDK finds the part by `toolCallId`.
      if ("errorText" in output) await chat.addToolOutput({ tool: tool as never, toolCallId: output.toolCallId, state: "output-error", errorText: output.errorText });
      else await chat.addToolOutput({ tool: tool as never, toolCallId: output.toolCallId, output: output.output as never });
    }
    // The SDK posts once the step has all its answers, by this very rule.
    const going = !this.detached.has(threadId) && shouldSendAutomatically({ messages: chat.messages });
    if (!going) this.resending.delete(threadId);
    return going;
  }

  /**
   * The page's connection to the server is back. An answer lost while it was
   * away is owed its one re-send, and a snapshot that looks the same as before
   * the drop would not bring the record to be read.
   */
  reconnected(): void {
    for (const threadId of [...this.unsent.keys()]) this.reread(threadId);
  }

  /**
   * The server turned this chat's answers down because the task has moved on
   * without it: what it holds — a card it shows as answered — is not what the
   * record says. It is read again, the way the next snapshot would have it
   * read, without waiting for one.
   */
  private resync(threadId: string): void {
    this.hydratedAt.delete(threadId);
    // A task waiting on the human is live with no stream to join, and was told
    // so (204) for the very `updatedAt` it still has here.
    this.idleAt.delete(threadId);
    const summary = this.latest.get(threadId);
    if (summary != null) this.reconcile(summary);
  }

  private history(threadId: string): Promise<ThreadRecord> {
    return api<ThreadRecord>(`/threads/${threadId}`, this.token);
  }

  /**
   * The history a joining client needs, and only then the live stream.
   *
   * The order is the whole point: a resume replays chunks that address parts of
   * the message this load puts in place, so it must never start first. That is
   * also why `useChat` is *not* given `resume: true` — its own mount effect
   * fires the resume in parallel with this load.
   */
  private async load(threadId: string, chat: Chat<UIMessage>): Promise<void> {
    const generation = this.generation;
    const record = await this.history(threadId);
    if (generation !== this.generation || this.chats.get(threadId) !== chat) return;
    this.hydrate(threadId, chat, record);
    // Kicked off, not awaited: `whenReady` must resolve with the history, or
    // the view sits on its spinner for as long as the resumed turn runs.
    // `resume` marks `resuming` synchronously, so the guards still hold.
    if (isLive(this.latest.get(threadId)?.status ?? "idle")) void this.resume(threadId);
  }

  /**
   * Whether a chat holds answers the record does not have yet and still waits
   * for: some cards of a step answered on this page, the rest not, so nothing
   * has been sent. Replacing the chat with the record then would put the
   * answered cards back to 「等待批准」 and lose the clicks. Once the record is
   * no longer waiting on that step — answered elsewhere, stopped — it is the
   * truth again.
   */
  private holdsAnswers(threadId: string, chat: Chat<UIMessage>, record: ThreadRecord): boolean {
    if (!this.answeredHere.has(threadId)) return false;
    const theirs = record.messages.at(-1);
    const waiting =
      theirs?.role === "assistant" &&
      theirs.id === chat.messages.at(-1)?.id &&
      theirs.parts.some((part) => isToolUIPart(part) && (part.state === "approval-requested" || (part.state === "input-available" && part.providerExecuted !== true)));
    if (!waiting) this.answeredHere.delete(threadId);
    return waiting;
  }

  private hydrate(threadId: string, chat: Chat<UIMessage>, record: ThreadRecord): void {
    if (this.holdsAnswers(threadId, chat, record)) {
      // Read, and nothing in it this chat is to take: not read again for this `updatedAt`.
      this.hydratedAt.set(threadId, record.updatedAt);
      return;
    }
    chat.messages = record.messages;
    this.settled.set(threadId, chat.messages);
    this.hydratedAt.set(threadId, record.updatedAt);
    this.detached.delete(threadId);
  }

  /**
   * Called with every `/api/state` snapshot. The live thread on screen gets
   * re-attached to its stream; a finished one gets its snapshot refreshed
   * whenever the server has touched the record since we last read it (a turn
   * that ended in an error leaves the counts equal and the content different).
   */
  observeThreads(summaries: readonly ThreadSummary[]): void {
    for (const summary of summaries) {
      this.latest.set(summary.id, summary);
      this.reconcile(summary);
    }
  }

  private reconcile(summary: ThreadSummary): void {
    const chat = this.chats.get(summary.id);
    if (chat == null) return;
    // An answer of this chat's is still owed to the server: the record is read
    // and the answer sent again before anything else is decided about the chat.
    if (this.unsent.has(summary.id)) {
      this.reread(summary.id);
      return;
    }

    if (isLive(summary.status)) {
      // Off screen, a live chat holds no stream: the run goes on without it.
      if (summary.id !== this.focused) {
        this.detach(summary.id);
        return;
      }
      // `ready` still held means the history is in flight; that load starts
      // the resume itself once the messages are in.
      if (this.resuming.has(summary.id) || this.ready.has(summary.id)) return;
      if (chat.status === "error") chat.clearError();
      // A settled chat on a live thread means this client is not following the
      // turn: another window or the server's own 排队 dispatcher started it, or
      // this chat let go of it off screen. The record holds what this chat does
      // not, so the history has to come first — see `attach`. Not again for an
      // `updatedAt` the stream endpoint already answered 204 for.
      if (chat.status === "ready" && this.idleAt.get(summary.id) !== summary.updatedAt) void this.attach(summary, chat);
      return;
    }

    this.idleAt.delete(summary.id);
    if (chat.status === "error") chat.clearError();
    this.refreshIfStale(summary, chat);
  }

  /**
   * Lets go of a chat's stream without stopping its run, which the server owns;
   * `attach` picks the turn up again.
   *
   * A request not yet answered is left alone unless `accepted` says the server
   * has it: cut too early, an approval answer would never arrive. `send` lets
   * go once it knows; an automatic send is let go of by the next snapshot.
   */
  private detach(threadId: string, accepted = false): void {
    // Back on screen, it asks again once: the 204 was about the task as it was then.
    this.idleAt.delete(threadId);
    const chat = this.chats.get(threadId);
    if (chat == null || this.accepting.has(threadId)) return;
    if (this.resuming.has(threadId)) this.leftWhileAsking.add(threadId);
    const holding = this.resuming.has(threadId) || chat.status === "streaming" || (accepted && chat.status === "submitted");
    if (!holding) return;
    this.detached.add(threadId);
    // What it holds stops mid-turn, so the next attach must read the record.
    this.hydratedAt.delete(threadId);
    void chat.stop().catch(() => undefined);
  }

  /** Snapshot refresh for a thread that is no longer streaming. */
  private refreshIfStale(summary: ThreadSummary, chat: Chat<UIMessage>): void {
    // `ready` also guards an optimistic user message: `send` leaves the chat
    // submitted/streaming, and only a settled chat may be replaced wholesale.
    if (chat.status !== "ready") return;
    if (this.resuming.has(summary.id) || this.ready.has(summary.id)) return;
    if (this.hydratedAt.get(summary.id) === summary.updatedAt) return;
    const generation = this.generation;
    const pending = this.history(summary.id)
      .then((record) => {
        if (generation !== this.generation || this.chats.get(summary.id) !== chat) return;
        if (chat.status !== "ready" || this.resuming.has(summary.id)) return;
        this.hydrate(summary.id, chat, record);
      })
      .catch((error: unknown) => {
        if (error instanceof Error) this.onError(error);
      })
      .finally(() => {
        if (this.ready.get(summary.id) === pending) this.ready.delete(summary.id);
      });
    // Parked in `ready` so a concurrent observe/resume does not race it.
    this.ready.set(summary.id, pending);
  }

  /**
   * Join a turn this client did not start: the history the server wrote when it
   * began, and only then the stream.
   *
   * Without the reload the user message the server appended by itself — 排队's
   * whole point — would be missing, and the replayed chunks would address an
   * assistant message that is not in this chat either. The load is parked in
   * `ready` so a concurrent snapshot does not race it, exactly like
   * `refreshIfStale` does.
   */
  private attach(summary: ThreadSummary, chat: Chat<UIMessage>): Promise<void> {
    const generation = this.generation;
    const fresh = this.hydratedAt.get(summary.id) === summary.updatedAt;
    const pending = (fresh ? Promise.resolve(undefined) : this.history(summary.id))
      .then((record) => {
        if (record == null || generation !== this.generation || this.chats.get(summary.id) !== chat) return;
        // Only a settled chat may be replaced wholesale; a resume that slipped
        // in first already owns the message list.
        if (chat.status !== "ready" || this.resuming.has(summary.id)) return;
        this.hydrate(summary.id, chat, record);
      })
      .catch((error: unknown) => {
        if (error instanceof Error) this.onError(error);
      })
      .finally(() => {
        if (this.ready.get(summary.id) === pending) this.ready.delete(summary.id);
      });
    this.ready.set(summary.id, pending);
    return pending.then(() => this.resume(summary.id));
  }

  /** Attach to the thread's active run. An idle thread answers 204 and resolves. */
  private async resume(threadId: string): Promise<void> {
    const chat = this.chats.get(threadId);
    if (chat == null || this.resuming.has(threadId) || threadId !== this.focused) return;
    // A request of this chat's own is on its way or streaming — an answer given
    // while the record was being read, say. Its response is the turn's stream;
    // a second one joined beside it would have two streams writing one message.
    if (chat.status === "submitted" || chat.status === "streaming") return;
    const generation = this.generation;
    // The answer is about the task as the snapshot showed it when the request left.
    const asked = this.latest.get(threadId)?.updatedAt;
    this.resuming.add(threadId);
    this.noStream.delete(threadId);
    this.leftWhileAsking.delete(threadId);
    try {
      await chat.resumeStream();
    } catch (error) {
      if (generation === this.generation && error instanceof Error) this.onError(error);
    } finally {
      if (generation === this.generation) {
        this.resuming.delete(threadId);
        const left = this.leftWhileAsking.delete(threadId);
        // 204: nothing to join. A stream that ran and ended, or dropped, is not
        // recorded — the next snapshot may attach again, as before.
        if (this.noStream.delete(threadId) && !left && asked != null && this.chats.get(threadId) === chat) this.idleAt.set(threadId, asked);
        // Left and come back while the request was out: the return found it
        // still asking and did nothing, so it is looked at again now.
        const summary = this.latest.get(threadId);
        if (left && summary != null && threadId === this.focused && this.chats.get(threadId) === chat) this.reconcile(summary);
      }
    }
  }

  /** Settles the waiter a `send` is holding, if there is one. */
  private settleAccept(threadId: string, error?: Error): void {
    const waiter = this.accepting.get(threadId);
    if (waiter == null) return;
    this.accepting.delete(threadId);
    if (error == null) waiter.resolve();
    else waiter.reject(error);
  }

  /**
   * 发送失败不吞草稿: resolves once the server has *accepted* the message, and
   * rejects when it refused it (409 运行中, 503 引擎不可用, a dead connection).
   * The caller clears the composer on the first and puts the text back on the
   * second.
   *
   * `sendMessage` itself only settles when the whole turn is over, and reports
   * its failures through `onError` rather than by throwing, so acceptance is
   * taken from the POST's own response — see the transport's `fetch` above.
   */
  async send(threadId: string, text: string, files: FileUIPart[] = []): Promise<void> {
    const chat = this.get(threadId);
    await this.whenReady(threadId);
    const before = chat.messages;
    const accepted = new Promise<void>((resolve, reject) => {
      this.accepting.set(threadId, { resolve, reject });
    });
    // Not awaited: it runs for as long as the turn does. Its outcome is only a
    // backstop for a request that never reached `fetch` at all.
    // 附件 ride along as `file` parts; a message may be nothing but them.
    void chat.sendMessage(files.length === 0 ? { text } : text === "" ? { files } : { text, files }).then(
      () => this.settleAccept(threadId),
      (error: unknown) => this.settleAccept(threadId, error instanceof Error ? error : new Error(String(error))),
    );
    try {
      await accepted;
    } catch (error) {
      // The optimistic user message must not stay in the log: it never went out.
      if (this.chats.get(threadId) === chat) chat.messages = before;
      throw error;
    }
    // Sent from a task already left — say a new one whose worktree took a
    // while: the server has the turn now, and this stream has no one to show it to.
    if (threadId !== this.focused) this.detach(threadId, true);
  }

  /** Client-side abort plus the server-side stop the abort alone cannot do. */
  async stop(threadId: string): Promise<void> {
    const chat = this.chats.get(threadId);
    await chat?.stop().catch(() => undefined);
    await api<void>(`/chat/${threadId}/stop`, this.token, { method: "POST" }).catch(() => undefined);
  }

  /** Drops a thread's chat, e.g. after it is deleted server-side. */
  forget(threadId: string): void {
    this.settleAccept(threadId, new Error("任务已删除"));
    this.chats.delete(threadId);
    this.ready.delete(threadId);
    this.resuming.delete(threadId);
    this.latest.delete(threadId);
    this.hydratedAt.delete(threadId);
    this.detached.delete(threadId);
    this.idleAt.delete(threadId);
    this.noStream.delete(threadId);
    this.leftWhileAsking.delete(threadId);
    this.settled.delete(threadId);
    this.posting.delete(threadId);
    this.unsent.delete(threadId);
    this.resending.delete(threadId);
  }

  dispose(): void {
    this.generation += 1;
    for (const threadId of [...this.accepting.keys()]) this.settleAccept(threadId, new Error("已断开"));
    for (const chat of this.chats.values()) void chat.stop().catch(() => undefined);
    this.chats.clear();
    this.ready.clear();
    this.resuming.clear();
    this.latest.clear();
    this.hydratedAt.clear();
    this.detached.clear();
    this.idleAt.clear();
    this.noStream.clear();
    this.leftWhileAsking.clear();
    this.settled.clear();
    this.posting.clear();
    this.unsent.clear();
    this.resending.clear();
    this.focused = null;
  }
}
