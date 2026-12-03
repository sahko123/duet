import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

export type UserContent = SDKUserMessage["message"]["content"];

/** Streaming-input prompt for query(): push user messages whenever, end() to finish. */
export class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | undefined;
  private ended = false;

  /** A message's content: plain text, or blocks (text, images, documents), with an optional id. */
  push(content: UserContent, uuid?: string): void {
    const msg: SDKUserMessage = {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      origin: { kind: "human" },
      // Our own id, kept in the transcript: what rewinding and forking point at.
      ...(uuid ? { uuid: uuid as SDKUserMessage["uuid"] } : {}),
    };
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve({ value: msg, done: false });
    } else {
      this.items.push(msg);
    }
  }

  end(): void {
    this.ended = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}
