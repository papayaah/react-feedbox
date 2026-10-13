export class EmailInboxError extends Error {
  constructor(message: string, public readonly status = 502) { super(message); }
}
