/** Airbnb 通知メールから抽出した 1 件のゲストメッセージ */
export interface GuestMessage {
  /** 送信者の表示名（例: "Thorsten"） */
  senderName: string
  /** 送信者の役割ラベル（例: "Booker" / "Guest" / "Host"） */
  senderRole: string
  /** メッセージ本文（改行保持・省略なし） */
  body: string
}

/** 通知メール 1 通の解析結果 */
export interface ParsedEmail {
  /** Airbnb スレッド ID。予約スレッドの一意キー */
  threadId: string | null
  /** リスティング ID */
  listingId: string | null
  listingName: string | null
  hostName: string | null
  /** DIGEST テンプレートのため配列。通常は 1 件 */
  messages: GuestMessage[]
  reservation: ReservationContext
  /** 元メールの Message-ID（返信ヘッダー組み立て用） */
  messageId: string | null
  /** 差出人（express@airbnb.com のはず） */
  from: string | null
  subject: string | null
  /** 解析できなかった項目のリスト。空なら完全解析 */
  warnings: string[]
}

export interface ReservationContext {
  checkinDate: string | null // "March 1, 2026"
  checkinWeekday: string | null // "Sunday"
  checkinTime: string | null // "4:00 PM"
  checkoutDate: string | null
  checkoutWeekday: string | null
  checkoutTime: string | null
  guests: string | null // "2 adults"
}
