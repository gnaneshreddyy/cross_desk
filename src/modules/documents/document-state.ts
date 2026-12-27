import * as Y from "yjs";

export function encodeStateFromContent(content: string, clientId?: number) {
  const ydoc = new Y.Doc();
  if (clientId !== undefined) {
    ydoc.clientID = clientId;
  }
  ydoc.getText("code").insert(0, content);
  return Buffer.from(Y.encodeStateAsUpdate(ydoc));
}

/**
 * The Yjs state of a stored document. Rows that only have text get a state built with a
 * fixed client id, so every server derives the same one and merging them does not
 * duplicate the text.
 */
export function loadStoredState(document: { yjsState: Uint8Array | null; content: string }) {
  return new Uint8Array(document.yjsState ?? encodeStateFromContent(document.content, 1));
}

export function contentFromYjsState(state?: Uint8Array | Buffer | null) {
  if (!state) {
    return "";
  }

  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, new Uint8Array(state));
  return ydoc.getText("code").toString();
}
