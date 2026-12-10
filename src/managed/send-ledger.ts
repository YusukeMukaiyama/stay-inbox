export interface SendClaim {
  state: 'attempted' | 'sent' | 'unknown'
  at: number
  sendId: string
}
// Message claims have no lease/TTL. Unknown attempts permanently block the thread.
export async function reserveSend(
  storage: DurableObjectStorage,
  messageId: string,
  threadId: string,
  sendId: string,
): Promise<boolean> {
  return storage.transaction(async tx => {
    if (await tx.get(`send:${messageId}`)) return false
    const current = await tx.get<SendClaim>(`thread:${threadId}`)
    if (current && (current.state !== 'sent' || current.at > Date.now() - 300000)) return false
    const claim: SendClaim = { state: 'attempted', at: Date.now(), sendId }
    await tx.put({ [`send:${messageId}`]: claim, [`thread:${threadId}`]: claim })
    return true
  })
}
export async function finishSend(
  storage: DurableObjectStorage,
  messageId: string,
  threadId: string,
  state: 'sent' | 'unknown',
): Promise<void> {
  await storage.transaction(async tx => {
    const claim = await tx.get<SendClaim>(`send:${messageId}`)
    if (!claim) throw new Error('send_claim_missing')
    const updated = { ...claim, state }
    await tx.put({ [`send:${messageId}`]: updated, [`thread:${threadId}`]: updated })
  })
}
