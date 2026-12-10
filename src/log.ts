type LogLevel = 'info' | 'warn' | 'error'
type Fields = Record<string, string | number | boolean | null | undefined>

/** 検索可能なJSONログ。本文・メールアドレス・LINE userIdなどの個人情報は渡さない。 */
export function log(level: LogLevel, event: string, fields: Fields = {}): void {
  const record = JSON.stringify({ event, ...fields })
  if (level === 'error') console.error(record)
  else if (level === 'warn') console.warn(record)
  else console.log(record)
}

export function errorMessage(error: unknown, maxLength = 1000): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, maxLength)
}
