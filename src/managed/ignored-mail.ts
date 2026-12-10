import { hash } from './crypto'
import type { Connection } from './types'

export const IGNORED_MAIL_REFERENCE_VERSION = 'ignored-mail-ref-v1' as const
// Recomputable during an authorized audit; neither the provider ID nor the mailbox address is logged.
export const ignoredMailReference = (c: Pick<Connection, 'tenant_id' | 'id'>, messageId: string) =>
  hash(JSON.stringify([IGNORED_MAIL_REFERENCE_VERSION, c.tenant_id, c.id, messageId]))
