export class DomainError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message)
    this.status = status
    this.code = code
    Object.assign(this, extra)
  }
}

export const fail = (status, code, message, extra) => {
  throw new DomainError(status, code, message, extra)
}
