// Realtime session for one open document: Yjs sync over Socket.IO, bound to Monaco,
// plus remote cursors/selections driven by the backend's presence events.
import { io, type Socket } from "socket.io-client";
import * as Y from "yjs";
import { MonacoBinding } from "y-monaco";
import { monaco } from "./monaco";

const REMOTE = Symbol("remote");

export type Presence = {
  socketId: string;
  userId: string;
  name: string;
  email: string;
  cursor?: { line: number; column: number };
  selection?: { anchor: { line: number; column: number }; head: { line: number; column: number } };
  typing?: boolean;
};

export type SyncStatus = "connecting" | "synced" | "syncing" | "offline" | "error";

type Handlers = {
  onStatus: (status: SyncStatus, detail?: string) => void;
  onPresence: (users: Presence[], selfSocketId: string | undefined) => void;
  onVersionCreated: () => void;
  onSaved: () => void;
};

const PALETTE = ["#e5484d", "#2f80ed", "#30a46c", "#f76b15", "#8e4ec6", "#0f9eae", "#d6409f", "#a18072"];

export function colorFor(userId: string) {
  let hash = 0;
  for (const char of userId) {
    hash = (hash * 31 + char.charCodeAt(0)) | 0;
  }
  return PALETTE[Math.abs(hash) % PALETTE.length];
}

export function connectSocket(token: string): Socket {
  return io({ auth: { token }, transports: ["websocket"] });
}

export class DocSession {
  readonly ydoc = new Y.Doc();
  readonly ytext = this.ydoc.getText("code");
  private binding?: MonacoBinding;
  private presence = new Map<string, Presence>();
  private decorations: monaco.editor.IEditorDecorationsCollection;
  private styleEl = document.createElement("style");
  private pendingAcks = 0;
  private typingTimer?: number;
  private presenceTimer?: number;
  private disposers: (() => void)[] = [];
  private synced = false;

  constructor(
    private socket: Socket,
    private roomId: string,
    private documentId: string,
    private editor: monaco.editor.IStandaloneCodeEditor,
    private model: monaco.editor.ITextModel,
    private handlers: Handlers
  ) {
    this.decorations = editor.createDecorationsCollection();
    document.head.append(this.styleEl);

    this.ydoc.on("update", this.onLocalUpdate);
    this.listen("connect", this.join);
    this.listen("disconnect", () => this.handlers.onStatus("offline"));
    this.listen("connect_error", (error: Error) => this.handlers.onStatus("error", error.message));
    this.listen("document:sync", this.onSync);
    this.listen("document:update", this.onRemoteUpdate);
    this.listen("document:saved", () => this.handlers.onSaved());
    this.listen("presence:list", ({ users }: { users: Presence[] }) => {
      this.presence = new Map(users.map((u) => [u.socketId, u]));
      this.renderPresence();
    });
    this.listen("presence:update", ({ user }: { user: Presence }) => {
      this.presence.set(user.socketId, user);
      this.renderPresence();
    });
    this.listen("room:user_left", ({ user }: { user?: Presence }) => {
      if (user) {
        this.presence.delete(user.socketId);
        this.renderPresence();
      }
    });
    this.listen("version:created", () => this.handlers.onVersionCreated());
    this.listen("error", (error: { message?: string }) => this.handlers.onStatus("error", error?.message));

    const cursorSub = editor.onDidChangeCursorSelection(() => this.schedulePresence());
    this.disposers.push(() => cursorSub.dispose());

    if (socket.connected) {
      this.join();
    } else {
      this.handlers.onStatus("connecting");
    }
  }

  private listen<T extends unknown[]>(event: string, handler: (...args: T) => void) {
    const fn = handler as (...args: unknown[]) => void;
    this.socket.on(event, fn);
    this.disposers.push(() => this.socket.off(event, fn));
  }

  private join = () => {
    this.handlers.onStatus("connecting");
    this.socket.emit("room:join", { roomId: this.roomId, documentId: this.documentId }, (res: { ok: boolean; message?: string }) => {
      if (!res?.ok) {
        this.handlers.onStatus("error", res?.message ?? "Could not join document");
      }
    });
  };

  private onSync = ({ documentId, state }: { documentId: string; state: number[] }) => {
    if (documentId !== this.documentId) {
      return;
    }
    const update = Uint8Array.from(state);
    Y.applyUpdate(this.ydoc, update, REMOTE);

    if (!this.synced) {
      this.synced = true;
      // Bind only after the first sync so Monaco starts from the server's text.
      this.binding = new MonacoBinding(this.ytext, this.model, new Set([this.editor]));
    } else {
      // Reconnected: push anything we typed while offline that the server lacks.
      const missing = Y.encodeStateAsUpdate(this.ydoc, Y.encodeStateVectorFromUpdate(update));
      if (missing.length > 2) {
        this.send(missing);
      }
    }
    this.updateStatus();
    this.schedulePresence();
  };

  private onRemoteUpdate = ({ documentId, update }: { documentId: string; update: number[] }) => {
    if (documentId === this.documentId) {
      Y.applyUpdate(this.ydoc, Uint8Array.from(update), REMOTE);
    }
  };

  private onLocalUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE || !this.synced) {
      return;
    }
    this.send(update);
    this.setTyping(true);
  };

  private send(update: Uint8Array) {
    this.pendingAcks++;
    this.updateStatus();
    this.socket.emit("document:update", { roomId: this.roomId, documentId: this.documentId, update }, (res: { ok: boolean; message?: string }) => {
      this.pendingAcks--;
      if (res?.ok) {
        this.updateStatus();
      } else {
        this.handlers.onStatus("error", res?.message ?? "Update rejected");
      }
    });
  }

  private updateStatus() {
    if (!this.socket.connected) {
      this.handlers.onStatus("offline");
    } else {
      this.handlers.onStatus(this.pendingAcks > 0 ? "syncing" : "synced");
    }
  }

  private setTyping(typing: boolean) {
    window.clearTimeout(this.typingTimer);
    if (typing) {
      this.typingTimer = window.setTimeout(() => this.setTyping(false), 1500);
    }
    this.emitPresence({ typing });
  }

  private schedulePresence() {
    window.clearTimeout(this.presenceTimer);
    this.presenceTimer = window.setTimeout(() => {
      const selection = this.editor.getSelection();
      if (!selection || !this.synced) {
        return;
      }
      const head = { line: selection.positionLineNumber, column: selection.positionColumn };
      const anchor = { line: selection.selectionStartLineNumber, column: selection.selectionStartColumn };
      this.emitPresence({ cursor: head, selection: { anchor, head } });
    }, 40);
  }

  private emitPresence(patch: Partial<Pick<Presence, "cursor" | "selection" | "typing">>) {
    if (this.socket.connected) {
      this.socket.emit("presence:update", { roomId: this.roomId, documentId: this.documentId, ...patch });
    }
  }

  private renderPresence() {
    const others = [...this.presence.values()].filter((p) => p.socketId !== this.socket.id);
    const rules: string[] = [];
    const decorations: monaco.editor.IModelDeltaDecoration[] = [];

    others.forEach((user, index) => {
      const color = colorFor(user.userId);
      const cls = `rc-${index}`;
      const label = JSON.stringify(user.name + (user.typing ? " ✎" : ""));
      rules.push(
        `.${cls}-sel { background: ${color}33; }`,
        `.${cls}-caret { border-left: 2px solid ${color}; margin-left: -1px; position: relative; }`,
        `.${cls}-caret::after { content: ${label}; background: ${color}; }`
      );

      if (user.selection) {
        const { anchor, head } = user.selection;
        const range = monaco.Range.fromPositions(
          { lineNumber: anchor.line, column: anchor.column },
          { lineNumber: head.line, column: head.column }
        );
        if (!range.isEmpty()) {
          decorations.push({ range, options: { className: `${cls}-sel` } });
        }
      }
      if (user.cursor) {
        const pos = this.model.validatePosition({ lineNumber: user.cursor.line, column: user.cursor.column });
        decorations.push({
          range: monaco.Range.fromPositions(pos, pos),
          options: {
            beforeContentClassName: `${cls}-caret remote-caret`,
            hoverMessage: { value: user.name },
            stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
          }
        });
      }
    });

    this.styleEl.textContent = rules.join("\n");
    this.decorations.set(decorations);
    this.handlers.onPresence([...this.presence.values()], this.socket.id);
  }

  /** Save the server's live state to the database now (it also autosaves). */
  save() {
    this.socket.emit("document:save", { documentId: this.documentId });
  }

  snapshot() {
    return new Promise<void>((resolve, reject) => {
      this.socket.emit("version:create", { documentId: this.documentId }, (res: { ok: boolean; message?: string }) =>
        res?.ok ? resolve() : reject(new Error(res?.message ?? "Snapshot failed"))
      );
    });
  }

  /**
   * Restore as an ordinary collaborative edit. The REST restore endpoint swaps the
   * server's Y.Doc for a new one, which open clients cannot merge with; replacing
   * the text through Yjs keeps every connected editor in sync.
   */
  replaceContent(content: string) {
    this.ydoc.transact(() => {
      this.ytext.delete(0, this.ytext.length);
      this.ytext.insert(0, content);
    });
  }

  dispose() {
    window.clearTimeout(this.typingTimer);
    window.clearTimeout(this.presenceTimer);
    if (this.socket.connected) {
      this.socket.emit("room:leave", { roomId: this.roomId, documentId: this.documentId });
    }
    this.disposers.forEach((d) => d());
    this.ydoc.off("update", this.onLocalUpdate);
    this.binding?.destroy();
    this.decorations.clear();
    this.styleEl.remove();
    this.ydoc.destroy();
  }
}
