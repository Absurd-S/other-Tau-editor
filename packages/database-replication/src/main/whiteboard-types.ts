export interface WhiteboardDocumentIdentity {
  databaseName: string;
  documentId: string;
  sourceId: string;
  baselineId: string;
  epoch: number;
}
export interface WhiteboardCheckpoint extends WhiteboardDocumentIdentity {
  revision: number;
  hash: string;
}
export interface JournalDocument extends WhiteboardCheckpoint {
  state: Uint8Array;
  projectedRevision: number;
  projectedHash: string;
}
