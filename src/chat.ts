import type { Bot } from 'mineflayer';

export type PlayerMessage = {
  id: string;
  player: string;
  text: string;
  receivedAt: number;
  channel?: 'chat' | 'whisper' | 'console';
};

/** Chat must not use the action lease: a long task cannot block replies. */
export interface ChatTransport {
  onMessage(handler: (message: PlayerMessage) => void): () => void;
  send(player: string, text: string): void;
}

export type MineflayerChatOptions = {
  dialogueMode?: 'natural' | 'technical';
  maxLength?: number;
  prefixPlayer?: boolean;
};

/**
 * Direct Mineflayer chat adapter. It must not go through ActionExecutor:
 * interaction replies should remain available while a long action holds the lease.
 */
export class MineflayerChatTransport implements ChatTransport {
  private readonly handlers = new Set<(message: PlayerMessage) => void>();
  private counter = 0;

  constructor(
    private readonly bot: Bot,
    private readonly options: MineflayerChatOptions = {},
  ) {
    bot.on('chat', this.onChat);
  }

  private readonly onChat = (username: string, message: string): void => {
    if (username === this.bot.username || !message.trim()) return;
    const event: PlayerMessage = {
      id: `chat-${Date.now()}-${++this.counter}`,
      player: username,
      text: message,
      receivedAt: Date.now(),
      channel: 'chat',
    };
    for (const handler of this.handlers) handler(event);
  };

  onMessage(handler: (message: PlayerMessage) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  setDialogueMode(mode: 'natural' | 'technical'): void {
    this.options.dialogueMode = mode;
  }

  send(player: string, text: string): void {
    const maxLength = Math.max(24, this.options.maxLength ?? 240);
    const clean = text.replace(/[\r\n\u0000-\u001f]/gu, ' ').trim();
    if (!clean) return;
    const mention = this.options.prefixPlayer ?? (this.options.dialogueMode !== 'natural');
    const prefix = !mention ? '' : `@${player} `;
    const maxChunks = 3;
    const chunks: string[] = [];
    let remaining = clean;
    while (remaining.length > 0 && chunks.length < maxChunks) {
      const chunkPrefix = chunks.length === 0 ? prefix : '';
      const budget = Math.max(16, maxLength - chunkPrefix.length);
      if (remaining.length <= budget || chunks.length === maxChunks - 1) {
        chunks.push((chunkPrefix + remaining).slice(0, maxLength));
        break;
      }
      const slice = remaining.slice(0, budget);
      let cut = -1;
      for (const sep of ['。', '！', '？', '；', '，', '. ', '! ', '? ', '; ', ' ']) {
        const idx = slice.lastIndexOf(sep);
        if (idx >= Math.floor(budget * 0.45)) {
          cut = Math.max(cut, idx + sep.length);
        }
      }
      if (cut <= 0) cut = budget;
      chunks.push(chunkPrefix + remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    try {
      for (const chunk of chunks) {
        // Natural messages may begin directly with player-provided text.
        if (chunk.trim()) this.bot.chat(this.options.dialogueMode === 'natural' && chunk.startsWith('/') ? '／' + chunk.slice(1) : chunk);
      }
    } catch {
      // Chat delivery is best-effort; a failed message must not fail the task.
    }
  }

  dispose(): void {
    this.bot.removeListener('chat', this.onChat);
    this.handlers.clear();
  }
}
