// Read/display only for already authorized CAVACAVA calendar rows.
// The daily snapshot proves booking identity; the private detail row supplies only its current remarks.
import { isFresh } from "../_shared/reservation_cavacava_toreta_reconcile.ts"

export type ToretaMemoTarget = {
  id: number; visit_at: string; party_size: number;
  snapshot: { visit_date: string; captured_at: string }; previous: unknown;
}
type Row = Record<string, unknown>
type Memo = { state: "captured"; text: string } | { state: "over-limit" }

const REMARKS_LIMIT = 20_000 // PostgreSQL length(text): Unicode code points, not JS UTF-16 units.
const CAPTURE_COLUMNS = "toreta_id,visit_at,party_size,status_label,remarks_text,detail_captured_at"
const BATCH_SIZE = 50 // Keeps the PostgREST in-list and each read bounded; its row cap cannot truncate a batch.
const MAX_IN_FLIGHT = 3
const MEMO_BUDGET_MS = 1_500 // One deadline for the optional stage, not a budget per batch.
const obj = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value)
const instant = (value: unknown) => typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ? Date.parse(value) : NaN
const validId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0
const exactId = (value: unknown) => typeof value === "string" && /^[1-9]\d{0,15}$/.test(value) ? Number(value) : value
const cancelled = /キャンセル|取消|取り消し|cancel/i

export async function loadCavacavaCurrentMemos(
  targets: Iterable<ToretaMemoTarget>,
  snapshotIdCounts: ReadonlyMap<number, number>,
  read: (columns: string, ids: number[], signal: AbortSignal) => PromiseLike<{ data: unknown; error: unknown }>,
  now: Date,
  requestSignal?: AbortSignal,
): Promise<Map<number, Memo>> {
  const requested = new Map<number, ToretaMemoTarget>()
  for (const target of targets) {
    if (validId(target.id) && snapshotIdCounts.get(target.id) === 1) requested.set(target.id, target)
  }
  const found = new Map<number, Memo>()
  const ids = [...requested.keys()]
  if (!ids.length || requestSignal?.aborted) return found
  const controller = new AbortController()
  const abort = () => controller.abort()
  const deadline = performance.now() + MEMO_BUDGET_MS
  let stop!: () => void
  const stopped = new Promise<void>(resolve => { stop = resolve })
  controller.signal.addEventListener("abort", stop, { once: true })
  requestSignal?.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(abort, MEMO_BUDGET_MS)
  const inBudget = () => !controller.signal.aborted && performance.now() < deadline

  const readBatch = async (batch: number[]) => {
    let data: unknown
    try {
      const result = await read(CAPTURE_COLUMNS, batch, controller.signal)
      if (!inBudget() || result.error) return
      data = result.data
    } catch {
      // The booking remains visible; the serializer explicitly labels missing remarks.
      return
    }
    if (!Array.isArray(data) || data.length > BATCH_SIZE) return
    const pending = new Set(batch), ambiguous = new Set<number>()
    for (const row of data) {
      if (!obj(row)) continue
      const id = exactId(row.toreta_id)
      if (!validId(id) || ambiguous.has(id)) continue
      if (!pending.delete(id)) {
        if (batch.includes(id)) { ambiguous.add(id); found.delete(id) }
        continue
      }
      const target = requested.get(id)!
      const visitAt = instant(target.visit_at)
      const capturedAt = instant(row.detail_captured_at)
      if (!Number.isFinite(visitAt) || instant(row.visit_at) !== visitAt ||
          row.party_size !== target.party_size || typeof row.status_label !== "string" ||
          !row.status_label.trim() || cancelled.test(row.status_label) ||
          !Number.isFinite(capturedAt) || typeof row.remarks_text !== "string") continue
      if (!isFresh({ visit_date: target.snapshot.visit_date, captured_at: new Date(capturedAt).toISOString(), rows: [] }, now)) continue
      const text = row.remarks_text
      // A newer snapshot's already-projected original must not be overwritten by older, different detail.
      if (typeof target.previous === "string" && target.previous !== text && capturedAt < instant(target.snapshot.captured_at)) continue
      const over = text.length > REMARKS_LIMIT &&
        (text.length > REMARKS_LIMIT * 2 || [...text].length > REMARKS_LIMIT)
      found.set(id, over ? { state: "over-limit" } : { state: "captured", text })
    }
  }
  let next = 0
  const worker = async () => {
    while (next < ids.length && inBudget()) {
      const start = next
      next += BATCH_SIZE
      await readBatch(ids.slice(start, next))
    }
  }
  try {
    const count = Math.min(MAX_IN_FLIGHT, Math.ceil(ids.length / BATCH_SIZE))
    // Passing a signal also cancels real I/O, but do not wait for a transport that ignores it.
    await Promise.race([Promise.all(Array.from({ length: count }, worker)), stopped])
  } finally {
    clearTimeout(timer)
    controller.signal.removeEventListener("abort", stop)
    requestSignal?.removeEventListener("abort", abort)
  }
  return found
}

const allergyTerm = /アレルギー|アレルゲン|アナフィラキシー|(?:乳糖|グルテン|食物)不耐(?:症)?|セリアック(?:病)?|\b(?:allerg(?:y|ies|ic)|anaphylaxis)\b/i
const dislikeTerm = /苦手|嫌い/
const allergyOffice = /アレルギー(?:表|書類|シート|講習|研修|対応表)/
const nonFoodDislike = /(?:カウンター|席|喫煙|騒音|大きな音|電話|英語|会話|階段|段差)[はがもをの\s]*苦手|苦手な(?:席|場所)/
const sharedUse = /同じ|同一|共用|共有|兼用|使い回し|別(?:の|々の|々に)/
const preparationResource = /油|オイル|ラード|鍋|釜|フライパン|フライヤー|グリル|鉄板|まな板|俎板|包丁|ナイフ|トング|菜箸|おたま|ざる|ボウル|へら|スパチュラ|ミキサー|オーブン|器具|用具|容器|機材|(?:調理|加熱|作業)(?:用|台|場|設備|スペース|テーブル|工程|に使)|(?:作業|調理)面/
const noAllergy = /^(?:いいえ|なし|無|無し|ありません|特になし|該当なし|なしです|アレルギー\s*なし|no|none)[。.]?$/i
const uncertain = /[?？]|可能性|かも|恐れ|疑い|不明|不確か|未(?:確認|確定|判明|定)|確認(?:中|待ち|予定|(?:が)?必要|する|します|して)|要確認|(?:本人|同席者|お客様)(?:に|へ|への|から)(?:後で)?(?:再)?確認|再確認|かどうか|か否か|訂正|撤回|(?:アレルギー|苦手|嫌い)(?:です)?か(?:[。．.]|$)/i
const missingAnswer = /未(?:回答|申告|聴取|記入|入力|取得|登録)|無回答|非該当/
const pendingAnswer = /保留|(?:回答|返答|連絡|折り返し)\s*待ち|後日|当日\s*(?:に\s*)?(?:確認|回答|連絡|相談)|(?:回答|返答)\s*(?:なし|未)|(?:これから|後で)\s*(?:確認|回答|連絡)|折り返します/
const statusOnly = /^(?:ご?(?:回答|返答|連絡|折り返し|確認|申告|記入|入力|受付|受領|予約)\s*[はをが]?\s*)?(?:保留(?:中)?|待ち|済(?:み)?|しました|します|なし|未(?:回答|申告|聴取|記入|入力|取得|登録|確認|確定|定)|無回答|不明|確認(?:中|待ち|必要|予定)|後日(?:\s*に?\s*(?:確認|回答|連絡)(?:します)?)?|当日\s*(?:に\s*)?(?:確認|回答|連絡|相談)|別途\s*(?:連絡|確認|回答)|要(?:相談|連絡|回答|記入))\s*(?:です)?$/
const genericAnswer = /^(?:(?:特に\s*|該当\s*)?(?:なし|無し|ない|無い|無|ありません)(?:です)?|(?:はい|いいえ|あり|有り|有|該当あり)(?:です)?|該当|非該当|対象外|その他|自由記入|空欄|未選択|未設定|選択してください|未指定|ありなし|有無|食材|料理|(?:食物)?アレルギー(?:あり)?|[nＮ]\s*[/.]?\s*a|none|no|yes|tbd|unknown|pending|null|[-―—ー・/\s]+)$/i
const administrativeAnswer = /^(?:備考|別紙|詳細|メモ|申告欄|伝言)(?:\s*(?:欄|は|を|に))*\s*(?:参照|確認|記載|あり|別途)|^(?:スタッフ|店員|店舗|お店|担当(?:者)?|本人|幹事|代表者|電話|メール|SMS|LINE)\s*(?:に|で|へ|から|の)?\s*(?:確認|連絡|伝達|相談|共有|回答|伝え)|^(?:席|窓際|カウンター|テーブル|個室|禁煙|喫煙)(?:$|[のをがは\s])/i
const dietaryField = /^(アレルギー|アレルゲン|苦手(?:な(?:食材|料理|もの|物))?|嫌いな(?:食材|料理|もの|物))\s*(?::\s*(.*)|$)/
const bracketedField = /^【(アレルギー|アレルゲン|苦手(?:な(?:食材|料理|もの|物))?|嫌いな(?:食材|料理|もの|物))】\s*:?\s*(.*)$/
const questionField = /^(?:Q\s*[.:)・-]\s*)?(アレルギー|アレルゲン|苦手(?:な(?:食材|料理|もの|物))?|嫌いな(?:食材|料理|もの|物))\s*(?:(?:は|が)?\s*(?:ありますか|ございますか|ありますでしょうか|あります|有無)|(?:ですか))?\s*\?\s*(.*)$/i
const answerPrefix = /^(?:※\s*)?(?:A|(?:ご)?回答)\s*[.:)・-]\s*/i

type DietaryKind = "allergy" | "dislikes"

type NoteAtom = { start: number; end: number; value: string; listKind?: DietaryKind }
type NoteHeading = { kind: DietaryKind | "request"; value: string; question: boolean }

const requestField = /^(?:【(?:ご?要望|ご?希望|席|座席|連絡(?:事項)?|予約内容)】\s*[:：]?\s*|(?:ご?要望|ご?希望|席|座席|連絡(?:事項)?|予約内容)\s*[:：]\s*)([\s\S]*)$/
const withdrawal = /訂正|修正|撤回|取り?\s*(?:消|下)|とり(?:けし|けす|さげ)|無効|誤(?:り|記|入力)|(?:先ほど|先程|前回|上記|先の).{0,24}(?:誤|間違|削除|不要)/
const claimRecord = /申告|登録|項目|記載|記入|回答|届出|届け出|報告/
const noDeclaration = /(?:あり|ござい)ません|(?:でき|分かり|わかり|取れ)(?:てい)?ません|(?:まだ|現時点).{0,32}(?:ない|ません|ず)|(?:聞い|聞き取れ|受け|決まっ|済ん)て?いない/
const ordinaryWithdrawal = /^(?:(?:窓際|窓側|カウンター|テーブル|個室)(?:の)?(?:お?席)?|お?座?席|予約)(?:の?(?:ご?希望|リクエスト|指定|お願い))?(?:のみ|だけ)?[をは]?(?:取り?消[しす]?|取り?下げ|撤回|キャンセル)(?:いた)?(?:します|しました|です|しますね|してください|てください|ます)?(?:が)?[。.!]?$/
// A party count is not a limit on foods, nor a count of claims. Only
// recognize it at the beginning of a complete declaration or topic.
const guestPrefix = /^(?:(?:大人)?[1-9一二三四五六七八九十][\d一二三四五六七八九十]*(?:人|名様?)(?:のうち|中)[、,]?)?(?:もう\s*)?(?:お?[1-9一二三四五六七八九十][\d一二三四五六七八九十]*(?:名様?|人)|お?ひとり)(?:だけ|のみ)?[はがの]?[、,:\s]*/

function noteHeading(value: string): NoteHeading | undefined {
  const question = value.match(questionField)
  const match = question ?? value.match(bracketedField) ?? value.match(dietaryField)
  if (match) return { kind: /^(?:アレルギー|アレルゲン)$/.test(match[1]) ? "allergy" : "dislikes",
    value: match[2] ?? "", question: !!question }
  const request = value.match(requestField)
  if (request) return { kind: "request", value: request[1], question: false }
}

type Break = { end: number; next: number }
function noteAtoms(text: string): NoteAtom[] | null {
  const brackets = new Map([['（', '）'], ['(', ')'], ['「', '」'], ['『', '』'], ['【', '】'], ['［', '］'], ['[', ']'], ['“', '”'], ['"', '"']])
  const closers = new Set(brackets.values()), stack: string[] = [], atoms: NoteAtom[] = []
  let breaks: Break[] = []
  let start = 0, firstOnLine = 0
  function emit(end: number, keepTrailingSpace = false) {
    const part = text.slice(start, end)
    const value = part.trim().normalize("NFKC")
    if (value) {
      const request = part.trimStart().match(requestField)?.[1]
      const nested = request && noteHeading(request.trim().normalize("NFKC"))
      const raw = request && nested && nested.kind !== "request" ? request : part.trimStart()
      const atom = { start: end - raw.length, end, value: raw.trim().normalize("NFKC") }
      const previous = atoms.at(-1)
      const inherited = previous && noteHeading(previous.value)
      atoms.push(...statements(text, atom, breaks, inherited && !inherited.value && inherited.kind !== "request" ? inherited.kind : undefined))
    }
    else if (keepTrailingSpace && end > start && atoms.length > firstOnLine) atoms[atoms.length - 1].end = end
    breaks = []
  }
  for (let i = 0; i < text.length; i++) {
    if (atoms.length > 256 || breaks.length > 512) return null
    const ch = text[i], pair = brackets.get(ch)
    if (ch === '"' && stack.at(-1) === ch) stack.pop()
    else if (pair) stack.push(pair)
    else if (closers.has(ch) && stack.pop() !== ch) return null
    if (stack.length) continue
    if (/[\r\n\u2028\u2029]/.test(ch)) {
      emit(i, true)
      if (ch === '\r' && text[i + 1] === '\n') i++
      start = i + 1
      firstOnLine = atoms.length
    } else if (/[:：]/.test(ch) && i - start <= 160 && /^(?:次の|以下|下記)/.test(text.slice(start, i)) &&
        scopeOperator(text.slice(start, i).normalize("NFKC"))) {
      emit(i)
      start = i + 1
    } else if (/[。！!]/.test(ch) || /[?？]/.test(ch) &&
        (noteHeading(text.slice(i + 1, i + 41).trim().normalize("NFKC")) ||
          /(?:です|ます|でしょう|ません)か$/.test(text.slice(Math.max(start, i - 10), i)) &&
          !/^[\s、,，､。]/.test(text[i + 1] ?? "") && !questionField.test(text.slice(start, Math.min(i + 1, start + 100)).normalize("NFKC")))) {
      emit(i + 1)
      start = i + 1
    } else if (/[\t 　;；、､,，・･/／]/.test(ch)) {
      let next = i + 1
      while (/[\t 　;；、､,，・･/／]/.test(text[next] ?? '')) next++
      const run = text.slice(i, next)
      if (run.length > 512 && /[、､,，・･/／]/.test(run)) return null
      if (/[;；]/.test(run) || /[、､,，]/.test(run) && /[\r\n\u2028\u2029]/.test(text[next] ?? '')) {
        emit(i)
        start = next
      } else if (i > start) breaks.push({ end: i, next })
      else if (start && /[。！!？?]/.test(text[start - 1]) && /[、､,，]/.test(run)) start = next
      i = next - 1
    }
  }
  if (stack.length) return null
  emit(text.length, true)
  // A line break can also be the pause after a subject or before a repair.
  // Reconnect only a grammatically unfinished topic, never two complete facts.
  const bound: NoteAtom[] = []
  for (const atom of atoms) {
    const last = bound.at(-1)
    const next = atom.value
    const repairTail = last && instead.test(last.value) && !/[。.!?]$/.test(last.value) &&
      !noteHeading(next) && !collective.test(next) && !kinds.some(k => mentions(k, next)) &&
      !mentionedFoods(next).size && (foodAction(next) || pending.test(next))
    if (last && (continues(last.value, next) || repairTail)) {
      last.end = atom.end
      last.value += "、" + atom.value
    } else bound.push(atom)
  }
  return bound
}

// Recognition is deliberately closed: a short string of letters can just as
// easily be an instruction. Only whole, known food names can enter an excerpt.
// Fold aliases for comparison, never for the text displayed to staff.
const foldFood = (s: string) => s.replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 96)).toLowerCase()
const foodNames = new Map<string, string>()
for (const aliases of `
  えび/海老/蝦 かに/蟹 甲殻類 甲殻類全般 貝 貝類 魚/さかな 魚類 魚介/魚介類 海鮮 青魚 生魚 刺身
  いか/烏賊 たこ/蛸 うに/雲丹 牡蠣/かき あわび/鮑 ほたて/帆立 いくら さば/鯖 鮭/さけ さーもん まぐろ/鮪
  卵/たまご/玉子/鶏卵 卵白 卵黄 牛乳/ぎゅうにゅう 乳 乳製品 小麦/こむぎ 小麦粉 そば/蕎麦 大豆/だいず ごま/胡麻
  くるみ/胡桃 落花生/ぴーなっつ/らっかせい あーもんど かしゅーなっつ まかだみあなっつ ぴすたちお なっつ/なっつ類 木の実
  やまいも/山芋 ぜらちん ぐるてん 乳糖 乳糖不耐症 ぐるてん不耐症 せりあっく病
  肉 肉類 牛肉 豚肉 鶏肉 鴨肉 羊肉 らむ らむ肉 鹿肉 馬肉 じびえ ればー 内臓 内臓肉 ほるもん
  香草 はーぶ ぱくちー/こりあんだー/香菜 せろり ぱせり みょうが/茗荷 大葉 しそ/紫蘇 三つ葉 ばじる
  にんにく/大蒜 ねぎ/葱 長ねぎ/長葱 玉ねぎ/玉葱/たまねぎ しょうが/生姜 ぴーまん ぱぷりか とまと なす/茄子
  にんじん/人参 きゅうり/胡瓜 きのこ/茸/きのこ類 しいたけ/椎茸 まっしゅるーむ とりゅふ たけのこ/筍 野菜 生野菜
  果物/ふるーつ もも/桃 りんご/林檎 きうい/きういふるーつ おれんじ ばなな いちご/苺 めろん まんごー あぼかど 柑橘類
  ちーず ぶるーちーず ばたー 生くりーむ よーぐると わさび/山葵 からし/辛子 ますたーど 唐辛子 こしょう/胡椒
  あるこーる お酒 酒 わいん 珈琲/こーひー ちょこれーと かかお 蜂蜜/はちみつ
`.trim().split(/\s+/)) {
  const names = aliases.split("/")
  for (const name of names) foodNames.set(name, names[0])
}
const foodMention = new RegExp([...foodNames.keys()].sort((a, b) => b.length - a.length).join("|"), "g")
// Read a whole name before looking for a conjunction (e.g. とまとと卵).
// Sticky matching prevents skipping unknown words or a dangling separator.
const foodListItem = new RegExp(`(${foodMention.source})(?:\\s*[、,・/と]\\s*(?=\\S)|$)`, "y")
const additionalItem = new RegExp(`(${foodMention.source})も$`, "y")
// Only collapse synonyms for deduplication. A class and a member may still
// qualify each other, but two members (shrimp and crab) are not synonyms.
const families = [
  ["甲殻類", "甲殻類全般", "えび", "かに"], ["甲殻類全般", "甲殻類", "えび", "かに"],
  ["卵", "卵白", "卵黄"], ["乳", "牛乳"], ["乳製品", "乳", "牛乳", "ばたー", "ちーず", "ぶるーちーず", "生くりーむ", "よーぐると"],
  ["なっつ", "木の実", "落花生", "くるみ", "あーもんど", "かしゅーなっつ", "まかだみあなっつ", "ぴすたちお"],
  ["貝類", "貝", "牡蠣", "あわび", "ほたて"], ["小麦", "小麦粉", "ぐるてん"],
  ["魚介", "魚", "魚類", "甲殻類", "えび", "かに", "貝", "貝類", "いか", "たこ", "うに", "牡蠣", "あわび", "ほたて"],
]
function mentionedFoods(s: string) {
  // 「ように」 is a connector, not a new topic that could clear a restriction.
  const folded = foldFood(s.replace(/(?:い|っ|し|べ)た(?=コース|こと)|(?:入口|入り口|出口|窓|お手洗い|トイレ)のそば/g, " "))
    .replace(/ように|ほかに|確かに|静かに|どこかに|その他|そのほか/g, " ")
  const names = new Set((folded.match(foodMention) ?? []).map(name => foodNames.get(name)!))
  const related = new Set(names)
  for (const [family, ...foods] of families) {
    if (names.has(family)) for (const food of foods) related.add(food)
    if (foods.some(food => names.has(food))) related.add(family)
  }
  return related
}
const review = { allergy: "アレルギーは要望の原文を確認", dislikes: "苦手は要望の原文を確認" }
const kinds: DietaryKind[] = ["allergy", "dislikes"]
const mentions = (kind: DietaryKind, value: string) => (kind === "allergy" ? allergyTerm : dislikeTerm).test(value)
type Declaration = { kind: DietaryKind; names: Set<string>; items: string[]; excerpt: string; omit?: Set<string> }
type Concern = { kinds: DietaryKind[]; names: Set<string>; except?: Set<string>; anchor?: Set<string>; remainderCount?: number; notify: boolean }

function plainDeclaration(kind: DietaryKind | undefined, value: string) {
  const body = value.replace(/[。.!]+$/, "").trim().replace(guestPrefix, "")
  const allergy = body.match(/^(?:アレルギー|アレルゲン)は(.{1,80})$/) ??
    body.match(/^(.{1,80}?)[はがの]?(?:アレルギー|アレルゲン)(?:が(?:ある|あります)|あり|有り|有|です)?$/)
  const dislike = body.match(/^(?:苦手|嫌い)(?:なの)?は(.{1,80})$/) ?? body.match(/^(.{1,80}?)[はがの]?(?:苦手|嫌い)(?:です)?$/)
  const explicit = allergy || /^(?:乳糖不耐症|グルテン不耐症|セリアック病)$/.test(body) ? "allergy" : dislike ? "dislikes" : undefined
  if (kind && explicit && kind !== explicit) return
  const category = explicit ?? kind
  if (!category) return
  const subject = (allergy?.[1] ?? dislike?.[1] ?? body).trim()
  const additional = explicit && /も(?:アレルギー|アレルゲン|苦手|嫌い)/.test(body)
  const names = new Set<string>()
  const items: string[] = []
  const folded = foldFood(subject)
  if (!folded) return
  for (let at = 0; at < folded.length;) {
    foodListItem.lastIndex = at
    // Prefer the whole name even when its final character could be a particle.
    additionalItem.lastIndex = at
    const match = foodListItem.exec(folded) ?? (additional && additionalItem.exec(folded))
    if (!match) return
    names.add(foodNames.get(match[1])!)
    items.push(subject.slice(at, at + match[1].length))
    at = foodListItem.lastIndex || additionalItem.lastIndex
  }
  return { kind: category, names, items }
}

// Administrative answers alone never warrant a food flag. They can still
// contradict a real declaration elsewhere, so do not discard their scope.
function statusAnswer(value: string) {
  const core = value.replace(/^(?:はい|yes)\s*[、,]\s*/i, "").replace(/[。.!・/]+$/, "").trim()
    .replace(/^[「『(](.*)[」』)]$/, "$1").trim()
  return /^(?:特に)?(?:なし|無し|ありません)(?:との(?:こと|事)(?:です)?|\(確認済み?\))$/.test(core) ||
    /(?:アレルギー|アレルゲン|苦手(?:な食材)?|申告)\s*(?:[はが]\s*)?(?:特に|とくに|全然|全く|まったく|一切)?(?:なし|無し|ない|無い|無)(?:です|との(?:こと|事)|\(確認済み?\))?$/.test(core) ||
    /(?:アレルギー|アレルゲン|苦手(?:な食材)?)の(?:確認|表|書類|シート)を(?:お願い(?:します|いたします)|(?:用意|送付)してください)$/.test(core) ||
    /(?:問題|支障|差し支え|心配)[はがも]?(?:なし|ない|無し|無い)(?:です)?[)」』]?$/.test(core) ||
    !core || statusOnly.test(core) || genericAnswer.test(core) || administrativeAnswer.test(core) ||
    missingAnswer.test(core) || awaiting.test(core) || pendingAnswer.test(core) || noDeclaration.test(core) || uncertain.test(core) ||
    /^(?:あり|有り|有)\(|^(?:記入|該当|申告)なし|^(?:回答|確認|連絡|受付|予約)(?:済|して|しました)|(?:では|じゃ)(?:ない|なさそう)/.test(core)
}

const seatRequest = /^(?:(?:お?子(?:供|ども|様)用の?|ベビー)(?:椅子|いす|イス|チェア)|(?:同じ(?:テーブル)?|同一|別の|窓側|窓際|静かな|カウンター|テーブル|個室|入口|出入口)(?:付近|に近い)?(?:の)?(?:座?席)?|座?席)(?:で|以外で|は|も|が|を)?(?:当日相談|希望(?:です|します)?|お願いします|不可で、(?:鉄板焼き|テーブル席|個室|カウンター席)に変更)?[。.!]?$/
const bookingProse = /^(?:(?:最後の)?要望行|記号や全角[^。]{0,30}そのまま)[。.!]?$/

// Require a logistics object and account for the *entire* clause. Consume
// time, party and booking tokens in either order before substring food search.
// Neither an unbound preparation instruction nor a withdrawal is filler.
const bookingObjects = [
  /(?:午[前後]|夜|夕方|昼)?[\d一二三四五六七八九十]+(?:時(?:半|\d{1,2}分?)?|:\d\d)(?:頃|ごろ|くらい|前後)?|[月火水木金土日]曜(?:日)?|ランチ|ディナー/y,
  /(?:合?計|総勢)?[\d一二三四五六七八九十]+(?:名様?|人|回目|歳|才|台|脚|組)|大人|おとな|成人|子供|子ども|こども|お子様|幼児|乳児|赤ちゃん|小学生/y,
  /予約(?:時間|日時|人数)?|来店(?:時間|人数)?|到着(?:時間)?|入店|人数|時間|時刻|日時|駐車場|電車|ベビーカー|車いす|車椅子|車|駅/y,
  /個室|窓際|窓側|テーブル|カウンター|座?席|椅子|イス|いす|お手洗い|(?:入り?口|出口)のそば|記念日|お祝い|領収書|会計|支払い|精算/y,
]
const bookingLinks = [
  /から|まで|合わせて|あわせて|合計|の計|予定|希望|いかが|別々|まとめて|一緒|ずつ|連れ|を含めて?|(?:な?ので|の?ため)|当日|遅れて|近く|付近|小さな|眺めの良い|結婚|用(?!意)|中/y,
  /です[がか]?|でしょうか|でした|ます[がか]?|ました|ませんか|お?伺[いう]|参り|行き|ありがとう|あり|ござい|います|なりそう|なり|しています|利用|置くスペース|離れないように|借り|用意|準備/y,
  /お願い|願い|でき|いたし|ください|下さい|いただ[きけ]|して|する|したこと|したい|した|伝えて|承知|変更|訂正|修正|済み?|よろしく|[とのでにをはがもおごし、,・:()+/]/y,
]
function bookingContext(value: string) {
  const text = value.replace(/\s/g, "").replace(/[。.!?]+$/, "")
  if (/^(?:どうぞ)?(?:よろしく)?お願い(?:いた)?します$/.test(text) || /^(?:どうも)?ありがとうございます$/.test(text)) return true
  let topic = false
  let at = 0
  function consume(token: RegExp) {
    token.lastIndex = at
    if (!token.test(text)) return false
    at = token.lastIndex
    return true
  }
  while (at < text.length) {
    if (bookingObjects.some(consume)) topic = true
    else if (!bookingLinks.some(consume)) return false
  }
  return topic
}

// A new logistics subject does not qualify a food just because its predicate
// is unfamiliar. Require positive evidence of that subject and veto mixed
// clauses, including references to an earlier declaration without a food name.
const logistics = /予約|到着|来店|入店|遅刻|遅延|遅れ|合流|[分時]ほど|[分時]程|電車|交通|渋滞|駐車|荷物|領収書|会計|支払|窓際|窓側|(?<!同)席(?!者)|テーブル|カウンター|個室|椅子|ベビーカー|車椅子|誕生日|記念日|サプライズ/
const preparationAction = /調理|作[るっり]|混[ぜ入ざ]|火[をが入]|加熱|焼|煮|蒸|揚|炙|炒|(?<!遅|時)刻|茹|ゆで|湯|ボイル|消毒|洗浄|切[っりる]|盛り付|熱を/
const cooking = (text: string) => preparationAction.test(text) ||
  /食[べ材品事物用]|料理|献立|メニュー|含[めむみ]|抜[きいく]|のぞ[くいき]|除|外し|出汁|だし|少量|微量|生(?!日)/.test(text)
const dietContext = /共用|共有|兼用|使[わ用]|必須|禁止|厳禁|不可|避け|断り|NG|駄目|ダメ|だめ|支障|症状|反応|対策|条件|例外|先程|先ほど|上記|上述|前述|先の|(?<![分時])前の|ただし|但し|確認中|未確認|聞き取|[こそ]の件|それ|少しなら/i
function independentBooking(text: string) {
  // Do not extend an arrangement across a clause boundary. A following
  // opaque instruction must pass its own check, even if no food was named.
  const part = text.replace(/(?:ます|です)が[、,]?(?:問題ありませんか|大丈夫ですか)[。!?]?$/, "")
  if (/[、,・/]|(?:ます|です)が(?=.)|け(?:ど|れど)(?=.)/.test(part)) return false
  // Only consume ambiguous words with their own logistics object. In
  // particular seat use does not license ignoring subsequent utensil use.
  // Start a time token once per digit run, even in a long numeric note.
  const residual = part.replace(/(?:座?席|窓際|窓側|テーブル|カウンター|個室|椅子|駐車場|時刻|時間|(?<!\d)\d+時(?:半|\d+分)?)(?:だけ|のみ)?[のをではがも]*(?:ご?(?:使用|利用)|使[えいうわっ])?(?:は|が)?(?:不可|禁止|NG|ダメ|必須|避け)?/gi, "")
  return logistics.test(part) && !kinds.some(k => mentions(k, text)) && !claimRecord.test(text) &&
    !withdrawal.test(text) && !preparationResource.test(text) && !cooking(text) && !dietContext.test(residual) &&
    !mentionedFoods(text).size
}

const courtesy = /^(?:もし)?(?:(?:でき|出来)(?:れば|ましたら|るだけ)|可能(?:なら|であれば|でしたら)|よろしければ)[、,\s]*/
// A time is logistics only with an explicit channel and a complete request.
// Consume the whole clause: never swallow a pending answer or a food rule.
const contactHour = /(?:午[前後]|夕方|夜)?[\d一二三四五六七八九十]{1,3}(?:時(?:半|\d{1,2}分)?|:\d\d)/
const contactRange = `(?:から|と|[〜~―–—−-])${contactHour.source}(?:まで)?(?:の?間)?`
const contactWindow = new RegExp(`^${contactHour.source}(?:${contactRange}|以降|以後|より後|まで|頃|ごろ|前後|から)?[にでを]?`)
const contactAction = /^(?:の?ご?連絡[をは]?)?(?:よろしく)?(?:お願い(?:いたします|します|できますか|できますでしょうか|申し上げます)|希望(?:です|します|いたします)|ください|下さい|(?:して)?(?:いただけ|頂け)ます(?:でしょう)?か)(?:が)?$/
function contactMethod(value: string) {
  const compact = value.replace(/\s/g, "").replace(/[。.!?]+$/, "")
  const scheduled = compact.replace(/^(?:お?電話|メール|SMS|LINE|ご?連絡)(?:でのご?連絡)?[はを][、,]?/i, "")
  const window = scheduled.match(contactWindow)
  if (window) {
    const tail = scheduled.slice(window[0].length)
    const action = tail.replace(/^(?:お?電話|メール|SMS|LINE|ご?連絡)(?:で|にて|を)?/i, "")
    if ((scheduled !== compact || action !== tail) && contactAction.test(action)) return true
  }
  if (scheduled !== compact && contactAction.test(scheduled)) return true
  const body = compact.replace(/^(?:ご?連絡(?:方法)?[はを])/, "")
    .replace(/^(?:メール|お?電話|SMS|LINE)(?:ではなくて?|でなく|よりも)[、,]?/i, "")
  const medium = body.match(/^(?:メール|お?電話|SMS|LINE|ご?連絡)(にて|で|を)?/i)
  if (!medium) return false
  const tail = body.slice(medium[0].length)
  if (!tail) return medium[1] === "にて" || medium[1] === "で"
  return contactAction.test(tail)
}
const bookingEnding = /[でをにがはも]?(?:希望(?:です|します|いたします)?|(?:よろしく)?お願い(?:します|いたします|申し上げます|でき(?:ますか|ますでしょうか|れば幸いです)|したい(?:です|のです)?)|していただけますか|だと助かります|(?:ご?来店|入店|到着|利用|持参)(?:します|予定(?:です)?|いたします)?|お?伺(?:います|いします|う(?:予定です)?)|参ります|行きます|あり|です)$/
function bookingPart(value: string) {
  const request = value.trim().replace(courtesy, "")
  if (contactMethod(request) || bookingReply.test(request.replace(/\s/g, "")) || seatRequest.test(request) || bookingContext(request) || independentBooking(request)) return true
  const topic = request.replace(/[。.!?]+$/, "").replace(bookingEnding, "")
    .replace(/(?:の?ご?(?:用意|準備|予約|対応|置き場)|での食事)$/, "").trim()
  return /^(?:静かな|奥の|窓際の?|窓側の?|広めの?|お子様用の?){0,3}(?:個室|テーブル|カウンター|ソファー?|お?座敷|窓際|窓側|お?座?席)(?:の?席)?$/.test(topic) ||
    /^(?:(?:お?誕生日|記念日|お祝い|バースデー|サプライズ)(?:のため|の)?)?(?:メッセージ)?(?:お祝い|プレート|花束|写真撮影)$/.test(topic) ||
    /^(?:(?:車|お?子(?:供|ども|様)用の?|ベビー)(?:椅子|いす|イス|チェア)|ベビーカー|駐車場|荷物)(?:\s*\d+\s*[台脚個])?$/.test(topic)
}
function bookingArrangement(value: string) {
  const normalized = value.replace(/^「([^「」]+)」と伝えました[。.]?$/, "$1")
    .replace(/致し/g, "いたし").replace(/おねがい/g, "お願い").replace(/お願い出来/g, "お願いでき")
  if (ordinaryWithdrawal.test(normalized) || bookingPart(normalized)) return true
  // A connector permits another arrangement, not arbitrary following prose.
  const parts = normalized.split(/(?:な?ので(?!す)|の?ため|から|(?<=ます|です)が|\?)[、,\s]*/)
    .flatMap(s => s.replace(courtesy, "").split(/[、,]|と(?!助かり)/)).filter(s => s.trim())
  if (parts.length > 1 && /^(?:お?誕生日|記念日|お祝い)$/.test(parts[0])) parts.shift()
  return parts.length > 0 && parts.every(s => bookingPart(s) || ordinaryWithdrawal.test(s))
}

// Only an unqualified reassurance is a negative answer. After consuming
// subject, particles and neutral adverbs, an intervening preparation phrase
// is evidence even when we don't know its verb or how the verb is inflected.
const outcome = /問題|支障|差し支え|心配|反応|症状|影響|差支え|大丈夫|平気|気に(?:な|し)/
const neutralModifier = /について|に関して|普通に|食べても|口にしても|召し上がっても|特に|とくに|全然|ぜんぜん|全く|まったく|一切|何も|何ら|何の|特段の|[はがものにとを、,・/()「」『』]/g
function qualifiedAnswer(value: string) {
  const text = value.replace(/\s/g, "")
  const at = text.search(outcome)
  if (at >= 0) {
    const before = text.slice(0, at).replace(/アレルギー|アレルゲン|苦手|嫌い/g, "")
    const modifier = foldFood(before).replace(foodMention, "").replace(neutralModifier, "")
    if (modifier && !missingAnswer.test(before) && !pendingAnswer.test(before) && !uncertain.test(before)) return true
  }
  return !noDeclaration.test(text) && /(?:加熱|ボイル|洗浄|火入れ|微量|生食|なら|れば|不可|厳禁|禁止)/.test(text)
}

// A joined request can contain two independent statements. Keep the original
// atom for display; split only residual evidence, never a list or an either/or.
function namedPredicate(text: string) {
  const match = text.match(/^(.{1,80}?)(?:に関する|の)?(?:申告|登録|項目)?(?:について|に関して)?[はをがも]/)
  if (match && plainDeclaration("allergy", match[1])) return { subject: match[1], tail: text.slice(match[0].length) }
}
function pairedRemainder(left: string, right: string) {
  return right.search(others) === 0 && !substitute.test(right) &&
    (editsClaim(left) || keepFocus.test(left) || unchanged.test(left) || foodAction(left)) && mentionedFoods(left).size > 0
}
function concernClauses(value: string) {
  if (/(?:アレルギー|苦手|嫌い|[)」』】])(?:です)?か|または|又は|あるいは|もしくは|どちら(?!も)|いずれか/.test(value)) return [value]
  value = value.replace(/([)」』】])(?:と|及び|および|並びに|ならびに)[、,]?/g, "$1、")
    .replace(/(?:ます|です|ません)か?が(?![、,]|$)/g, "$&、")
    .replace(/(?:撤回して|取り?消して|取り?下げて|残して|維持して|継続して)(?![、,]|から|くだ|下さ|いただ|頂|もら|ほし|欲し|お[いき]|$)/g, "$&、")
    .replace(/[、,](?=そちら|そこ|その席)/g, "")
    .replace(/(?<=ではなく|でなく)[、,](?=メール|お?電話|SMS|LINE)/gi, "")
  const parts: string[] = []
  let depth = 0, start = 0
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (/[([「『【]/.test(ch)) depth++
    if (/[)\]」』】]/.test(ch)) depth--
    if (depth || !/[、,・/]/.test(ch)) continue
    const part = value.slice(start, i).trim()
    if (courtesy.test(part) && !part.replace(courtesy, "")) continue
    if (/ので$/.test(part) && /^(?:よろしく)?お願い(?:いた)?します[。.!]?$/.test(value.slice(i + 1))) continue
    parts.push(part)
    start = i + 1
  }
  if (!parts.length) return [value]
  parts.push(value.slice(start).trim())
  let reordered = false
  const clauses: string[] = []
  const dietary = (s: string) => kinds.some(k => mentions(k, s)) && mentionedFoods(s).size > 0
  start = 0
  for (let i = 1; i < parts.length; i++) {
    const left = parts[i - 1], right = parts[i]
    if (pairedRemainder(left, right) || continues(left, right)) continue
    // A fronted remainder refers to the named half of the same contrast.
    if (left.search(others) === 0 && !substitute.test(left) && !mentionedFoods(left).size &&
        (editsClaim(left) || keepFocus.test(left) || unchanged.test(left)) &&
        mentionedFoods(right).size && (onlyItem.test(right) || editsClaim(right) || keepFocus.test(right))) {
      parts[i - 1] = right.replace(/[。.!]+$/, "")
      parts[i] = left
      reordered = true
      continue
    }
    const predicate = (withdrawal.test(left) || keepFocus.test(left) || unchanged.test(left) ||
      /食べ|口に|できず|(?:だけ|のみ)で$/.test(left)) && mentionedFoods(left).size ||
      /(?:可|禁止|問題ありません)[。.!]?$/.test(left)
    if (dietary(left) && dietary(right) || predicate && mentionedFoods(right).size ||
        bookingArrangement(left) || bookingArrangement(right) ||
        sharedUse.test(right) && preparationResource.test(right) && mentionedFoods(left).size ||
        mentionedFoods(left).size && mentionedFoods(right).size && /(?:です|ます|ください|お願い|禁止|不可|撤回|訂正)$/.test(left)) {
      clauses.push(parts.slice(start, i).join("、"))
      start = i
    }
  }
  if (!start && !reordered) return [value]
  clauses.push(parts.slice(start).join("、"))
  return clauses
}

// Resolve the target before comparing declarations. A mention can identify
// the object, an exception, or merely an example in a wider withdrawal.
const correctionIntro = /^※?(?:(?:アレルギー|苦手)(?:の申告)?の)?(?:訂正|修正|変更)(?!する|したい|対象|の対象|なし|あり|しない)(?:後(?:の|は|も|:)?|です|いたします|します|して|があります)?[。.!、,:]*/
// Strip only complete outer topics. An inventory can precede the selector
// or follow it. Counts of people and the order of fields never bind a food.
const categoryHead = /^(?:アレルギー|アレルゲン|苦手(?:な(?:食材|料理|もの|物))?|嫌い|両区分)(?:と|及び|および|も(?=苦手|アレルギー)|・)?/
const inventoryHead = /^(?:合計|全部で|計|全)?[\d一二三四五六七八九十]{1,5}(?:件|つ|品|項目|種類)(?:とも)?|^(?:すべて|全て|全部|全件|両方(?:とも)?|双方(?:とも)?|どれも|どちらも|いずれも|全(?=申告|登録|項目|食材))/
const recordHead = /^(?:(?:前回|先程|先ほど|以前|今回|先|当初|上記)の)?(?:申告(?:欄|した)?|登録|記載|項目|回答|届出|内容)/
const topicLink = /^(?:の?うち|の中で|について|に関して|の中から|中|から|で(?!す)|の|を|は|が|も|:)(?:は|も)?[、,]*/
const timeTopic = /^(?:今(?:では|でも|は|も)|現在(?:は|も)?|今のところ|今後は|もう|まだ|引き続き|これまで通り)[、,]*/
function claimDomain(input: string) {
  let text = input.replace(/\s/g, "")
  let quantified = false, total: number | undefined
  // No unbounded repeated groups: consume one token per step and leave
  // the remainder intact when we cannot prove it is a topic.
  for (let i = 0; i < 16 && text; i++) {
    const intro = text.match(guestPrefix) ?? text.match(timeTopic) ?? text.match(correctionIntro)
    if (intro) {
      text = text.slice(intro[0].length).replace(/^分の/, "")
      continue
    }
    if (/^(?:アレルギー|アレルゲン|苦手|嫌い|申告)(?:[がはの]|で[はも]|じゃ)?(?:ない|なし|ありません|ある|あります|な(?=のは))(?:のは|ものは|食材は)/.test(text)) break
    const count = text.match(inventoryHead)
    const head = count ?? text.match(categoryHead) ?? text.match(recordHead)
    if (!head) break
    quantified ||= !!count || head[0] === "両区分"
    if (count && !/全|合計|計/.test(count[0])) total ??= recordCount(count[0])
    text = text.slice(head[0].length).replace(/^(?:だけ|のみ)/, "").replace(topicLink, "").replace(/^[、,]+/, "")
  }
  return { text, quantified, total }
}
const onlyItem = /(?<!いた)だけ|のみ/
const focus = /(?:ものは|のは|対象は|対象となるのは|食材は|食べ物は|食品は|品目は|項目は|申告は|のが|対象:|撤回は|取り?消しは|取り?下げは)[、,]?/
const keepFocus = /残[すしさるらっ]|維持|継続|正し(?:く|い)|訂正後|変更後|修正後/
const exception = /以外|いがい|を?(?:除|のぞ)(?:く|き|いて|いた|けば|外)|の(?:ほか|他)(?=は|の|を|、)|[をはが]?例外(?:とし(?:て)?|にして|に|で)/
const others = /残り|それ以外|その(?:他|ほか)|ほか|他(?=[はをのも全す、,])|あとは/
// Quantify the domain, not people or the number of portions in a dish.
const claimSet = /全て|すべて|全部|まとめて|一切|(?:どれ|いずれ|どちら|何|なん)(?:で)?も|両方|双方|ど(?:の|んな)(?:食材|食べ物|食品|品|もの|料理)|全(?:件|品|項目|食材|申告|登録|食べ物|食品)|[\d一二三四五六七八九十]{1,5}(?:件|品|つ|項目|種類)/
const allClaims = /(?:全て|すべて|全部|全|一切)の?(?:食材|食べ物|食品|申告|内容|項目|登録)|(?:申告|内容|項目|登録)[はをも]?(?:全て|すべて|全部|一切)|全件/

// A request to change the dish is not an edit of the declaration. Recognize
// a change of record by its object or a replacement list, not by 変更 alone.
function editsClaim(value: string) {
  if (withdrawal.test(value)) return true
  const action = value.search(/変更|削除/)
  if (action < 0) return false
  const object = value.slice(0, action).replace(/\s/g, "").split(/[、,()]/).pop()!
  return claimRecord.test(object) || /(?:アレルギー|苦手|嫌い)[はを]?$|(?:だけ|のみ)[にと]$/.test(object) || /^変更後/.test(value)
}

// The quantifier selects a set. The predicate determines whether that set
// changes or survives. Neither a particle nor an unfamiliar verb decides it.
// A conflict leaves both possible sets for review, never a guessed survivor.
type Effect = "change" | "keep" | "unknown"
// Resolve an effect only when the speaker actually commits to it. Do not
// confuse a question about the claim with a courteous request to prepare it.
const unresolved = /かどうか|か否か|かも(?!ら)|未(?:定|確認|確定)|不明|不確か|確認(?:中|待ち)|検討|相談|どちら(?!も|でも)|いずれか|か[、,]|かは?(?:まだ|当日|後日|要確認|確認|わか|分か|決|迷|覚|怪|と存じ)|保留|断定|(?<!可能)でしょうか|確証|自信|可能性|おそらく|恐らく|たぶん|多分|恐れ|かしら|気がし|思います|と(?:も)?(?:言|いえ|思|断言)|はっきり|判断でき/
const indirectNegation = /わけ|訳で|つもりは|ということは|とは(?:言|いえ|限|思|断|決|聞|考|分|わか|確定|確認)|意味では|限らな|なくも|ない(?:こと|事|の?では|とも|と[はも])|なくは|(?:だけ|のみ)では(?:ない|ありません)/
function uncommitted(value: string) {
  const body = value.replace(/[。.!?]+$/, "")
  return unresolved.test(body) || indirectNegation.test(body) ||
    /(?:です|ます|ない|る)か$/.test(body) && !/(?:いただけ|頂け|もらえ|お願いでき|お願い出来|(?:変更|調理)でき|可能)(?:です|ます)か$/.test(body)
}
const unchanged = /(?:申告|登録|記載|回答|当初|従来|これまで|以前|元)の?(?:通り|[とど]おり|まま)|変更(?:は|が)?(?:なし|無し|ない|ありません|ございません)|原状維持|そのまま/
const replacement = /^(?:の(?:申告|登録|項目))?[にと](?:訂正|変更|修正|絞|しぼ|限定|限[るりっ]|して(?:下さ|くださ|ほし|いた|頂)|します|する|なり|なっ)/
const nominalEnd = /^(?:(?:が|は)(?:アレルギー|苦手|嫌い|対象))?(?:です|なんです|でした|でございます|ですので|で)?(?:よろしく)?(?:(?:お|御)?(?:願い|ねがい)(?:致|いた|出来|でき)?(?:します|ますか|申し上げます)?|結構です|よろしいです|(?<=で)大丈夫です|構いません|とさせて(?:いただきます|下さい|ください))?[。.!?]*$/
const substitute = /^(?:を|は)?[、,]?(?:他|ほか|別)の(?:お?料理|食材|品|メニュー|もの|食品)/
const foodAction = (s: string) => cooking(s) || outcome.test(s) ||
  /使[用えうわっ]|可(?!能性)|禁止|厳禁|避け|だめ|ダメ|NG|OK|口に|召し上が|別の(?:お?皿|器)/i.test(s)

// Separate the sign of each record operation from the set it governs. A
// negative withdrawal preserves the claim; a negative retention does not.
const recordOperation = /(?:取り?消[すさし]?|取り?下げ|撤回|削除|訂正(?!後)|修正(?!後)|変更(?!後)|解除|取り?やめ|キャンセル|残[すさしるらっ]|維持|継続)(?:は?(?:し|いたし|せ))?(?:たく)?(?:ない|無い|ありません|ません|ず|ぬ|なかった)?/g
const negated = /ない|無い|無理|ません|ず|ぬ|なかった/
function recordEffect(body: string): Effect | undefined {
  let result: Effect | undefined
  for (const [verb] of body.matchAll(recordOperation)) {
    const next = keepFocus.test(verb) !== negated.test(verb) ? "keep" : "change"
    if (result && result !== next) return "unknown"
    result = next
  }
  return result
}

// Match a whole predicate, not a substring such as 食べ in a prohibition.
// A preparation or dosage modifier prevents this bare-ability reading.
const eating = /^(?:どうしても|全く|まったく|絶対に?|普通に)?(?:食べら?れ|食べる(?:こと|事)[がのはも]?(?:でき|出来)|食べるの[がは](?=無理)|口に(?:でき|出来|入れられ|する(?:こと|事)[がのはも]?(?:でき|出来))|いただけ|頂け)(ない|ません|無い|無理|ず|ます|る|なくな(?:る|った|りま(?:す|した))|るようにな(?:る|った|りま(?:す|した)|ってい(?:ない|ません)))(?:(?:の|ん|そう|との(?:こと|事))?です|でした)?(?:ので(?:よろしく)?お願い(?:いた)?します)?$/
const permission = /^(?:食べて|口にして|食べちゃ|口にしちゃ)(?:は?(?:いけ(?:ない|ません)|なら(?:ない|なかった|ぬ)|なりません|だめ|ダメ|駄目|禁止)|も?(?:いい|よい|良い|構いません|大丈夫))(?:(?:の|ん|そう|との(?:こと|事))?です)?(?:ので(?:よろしく)?お願い(?:いた)?します)?$/
const presence = /^(?:アレルギー|アレルゲン|苦手(?:な食材)?|嫌い|申告)(?:[はがもの]|じゃ|では)?(?:特に)?(な|あり|ある|あります|ない|なし|無し|ありません|ございません)(?:です)?$/
function stripSetHead(value: string) {
  let tail = value
  for (let i = 0; i < 12; i++) {
    const head = tail.match(timeTopic) ?? tail.match(inventoryHead) ??
      tail.match(/^(?:なら|もの|ほか|他|残り|あとは|食品|食材|食べ物|何でも|とも|[がをにはのも])/)
    if (!head) break
    tail = tail.slice(head[0].length)
  }
  return tail
}
function bareEffect(body: string): Effect | undefined {
  const tail = stripSetHead(body.replace(/[。.!、,]+$/, "").replace(/(?<=ます|です|ません)が$/, ""))
  const ability = tail.match(eating)
  if (ability) return negated.test(ability[1]) || /なくな/.test(ability[1]) ? "keep" : "change"
  if (/^(?:食べる|口にする)(?:の|こと)[はがを]?(?:禁止|厳禁)(?:です|されてい(?:る|ます))?$/.test(tail)) return "keep"
  if (permission.test(tail)) return /いけ|なら|なりません|だめ|ダメ|駄目|禁止/.test(tail) ? "keep" : "change"
  const statement = tail.match(presence)
  if (statement) return /ない|なし|無し|ません/.test(statement[1]) ? "change" : "keep"
}

// A named confirmation is neutral only when its entire predicate commits
// to keeping that claim. A second, unrelated subject gets its own decision.
function confirmsRecord(value: string) {
  const { text } = claimDomain(value)
  if (onlyItem.test(text) || exception.test(text) || uncommitted(text)) return false
  const named = namedPredicate(text)
  const tail = (named?.tail ?? text).replace(/[。.!]+$/, "").replace(/(?<=ます|です|ません)が$/, "")
  if (named && bareEffect(tail) === "keep") return true
  if (foodAction(text)) return false
  const status = tail.replace(/^(?:最初|当初)の/, "").replace(unchanged, "")
  if (status !== tail && /^(?:で変更ありません|でお願いします|にして(?:ください)?|で|です[が]?|ありません[が]?|が)?$/.test(status)) return true
  const action = status.match(recordOperation)
  return action?.length === 1 && recordEffect(status) === "keep" &&
    /^(?:ます|です|て(?:ください|下さい|いただき|いただけますか)?|で(?:ください|下さい)?|が)?$/.test(status.replace(recordOperation, ""))
}
function predicateEffect(tail: string, front?: Effect): Effect {
  const body = tail.replace(/[、,]/g, "").replace(/(?<=ます|です|ません)が$/, "")
  if (uncommitted(body) || front === "unknown") return "unknown"
  const sign = bareEffect(body)
  if (sign) return front && front !== sign ? "unknown" : sign
  if (front && nominalEnd.test(stripSetHead(body).replace(/^(?:申告|項目|登録)/, ""))) return front
  if (nominalEnd.test(body.replace(/^の(?:申告|項目|登録|食材|食べ物|もの)/, ""))) return front ?? "keep"
  if (/(?:ます|です|したい)が|ただし|但し/.test(body)) return "unknown"
  // A nonstandard negative ending is not evidence of permission. Only a
  // preparation modifier can turn a refusal into a qualified instruction.
  const denial = body.search(/(?:食べ(?:ら?れ|る(?:こと|事)[がのはも]?(?:でき|出来))|口に(?:でき|出来|入れられ))(?:ない|無い|ません|ず|なかった|なくな)|(?:食べて|口にして)は?(?:いけ|なら|なりません)/)
  if (denial >= 0 && !/(?:生|少量|微量|なら|ても|でも|と|たら|れば|状態|まま|場合|だけで|ては|では)/.test(body.slice(0, denial)) &&
      !preparationAction.test(body)) return "unknown"
  const qualified = foodAction(body.replace(/削除|食材の?申告/g, ""))
  const operation = recordEffect(body.replace(unchanged, "").replace(replacement, "").replace(/残すように?(?:訂正|修正|変更)/, "残す"))
  const preserves = /^(?:を)?残すように?(?:訂正|変更|修正)/.test(body) || replacement.test(body) || unchanged.test(body) && !qualified ||
    /正し(?:い|く)|訂正後|変更後|修正後/.test(body)
  if (preserves) {
    if (qualified || front === "change" || operation === "unknown" || operation === "change" ||
        replacement.test(body) && negated.test(body)) return "unknown"
    return "keep"
  }
  if (operation && (operation !== "change" || !qualified)) return qualified || front && operation !== front ? "unknown" : operation
  if (qualified || editsClaim(body) || /替え/.test(body)) return front === "keep" ? "unknown" : "change"
  return "unknown"
}

// 除く either selects the complement or describes removing an ingredient
// from a dish. Only the former reverses the selector. The inflection けば
// does not resolve this: look for a quantified set or a concrete dish.
function exclusionRole(subject: string, token: string, tail: string, edit: boolean) {
  if (/^も(?!ら|の)/.test(tail)) return "unknown"
  if (/取り$|から$|(?:料理|食事|メニュー|コース)から/.test(subject)) return "dish"
  if (edit && (claimRecord.test(tail) || withdrawal.test(tail))) return "set"
  if (substitute.test(tail) && /変更|替え/.test(tail)) return "dish"
  if (/いた$/.test(token) && /^(?:(?:すべて|全て|全部|他|ほか)の?)?(?:お?料理|食事|メニュー|コース|もの|物|状態|場合)/.test(tail)) return "dish"
  if (tail.search(others) === 0 || tail.search(claimSet) === 0 || claimRecord.test(tail) ||
      /く$/.test(token) && /^(?:食材|食べ物|食品)/.test(tail) ||
      /^(?:少量|微量|加熱|生|調理|食材|出汁|だし)?(?:なら|は|のみ)?(?:不可|可能|可)/.test(tail)) return "set"
  if (foodAction(tail) || /頂[けき]|いただ|下さ|くださ|くれ|貰|もら|ほし|欲し|願|希望|提供|用意|おいて|結構/.test(tail)) return "dish"
  return "unknown"
}

function recordCount(text: string) {
  const value = text.match(/([\d一二三四五六七八九十]{1,5})(?:件|項目)/)?.[1]
  if (!value) return
  if (/^\d+$/.test(value)) return Number(value)
  const [tens, units] = value.split("十")
  const digit = (s: string) => "一二三四五六七八九".indexOf(s) + 1
  if (units === undefined) return digit(tens)
  return 10 * (tens ? digit(tens) : 1) + (units ? digit(units) : 0)
}

function concernTarget(value: string, names: Set<string>, directive: boolean) {
  const domain = claimDomain(value)
  let text = domain.text
  const all = { names: new Set<string>() }
  const named = { names }
  const inclusive = text.match(/(?:だけ|のみ)(?:では?な(?:く|い)|じゃな(?:く|い)|ならず|に限らず)/)
  if (inclusive) {
    const rest = text.slice(inclusive.index! + inclusive[0].length)
    // XだけでなくYも is a union, not a restriction to X. A named pair
    // leaves unrelated declarations alone; an open set does not.
    return mentionedFoods(rest).size && !claimSet.test(rest) && !others.test(rest) ? named : all
  }
  // An explicit contrast with the remainder partitions the list even if
  // だけ is omitted. Require a complete subject and two predicates; do not
  // interpret a bare 他の料理 (substitution) as a second declaration.
  const partition = text.match(others)
  if (partition) {
    const left = text.slice(0, partition.index)
    const object = namedPredicate(left)?.subject
    if (object && !onlyItem.test(left) && !exception.test(left) && pairedRemainder(left, text.slice(partition.index))) {
      text = object + "だけ" + text.slice(object.length)
    }
  }
  const excluded = text.match(exception)
  const only = text.match(onlyItem)
  // In Xだけを除く, だけ narrows X; it does not govern the exclusion.
  const narrowed = only && excluded && only.index! < excluded.index! &&
    /^[、,をは]*$/.test(text.slice(only.index! + only[0].length, excluded.index))
  const limit = only && !narrowed && (!excluded || only.index! < excluded.index!) ? only : excluded
  if (limit) {
    let subject = text.slice(0, narrowed ? only!.index : limit.index).replace(/[、,]+$/, "")
      .replace(/(?:の)?(?:アレルギー|アレルゲン|苦手)?(?:の?申告|の登録|の件)$/, "")
    const tail = text.slice(limit.index! + limit[0].length).replace(/^[、,]+/, "")
    let { quantified, total } = domain
    // Isolate the entire governing predicate BEFORE extracting the food.
    // A topic marker in the predicate itself is not a second food selector.
    const topic = subject.match(focus)
    let front: Effect | undefined
    if (topic) {
      const predicate = subject.slice(0, topic.index) || topic[0].replace(/は[、,]?$/, "")
      if (bareEffect(predicate) || keepFocus.test(predicate) || editsClaim(predicate) || foodAction(predicate) || recordEffect(predicate)) {
        front = predicateEffect(predicate)
        const nested = claimDomain(subject.slice(topic.index! + topic[0].length).replace(/^実は[、,]?/, ""))
        subject = nested.text
        quantified ||= nested.quantified
        total ??= nested.total
      }
    }
    const global = quantified || claimSet.test(tail)
    const undecided = { ...all, anchor: global ? undefined : names }
    if (uncommitted(text)) return undecided
    if (/含[むめみ]|ふく[むめみ]/.test(tail) && (claimSet.test(tail) || directive)) return all
    if (/(?:加熱|生|蒸し|焼き|調理|出汁|だし|もの|状態|場合|料理|メニュー|食事|コース|少量|微量)$/.test(subject) && !directive) return named
    const removal = /(?:除|のぞ)/.test(limit[0])
    const inverse = limit === excluded
    let effect: Effect
    if (removal) {
      const role = exclusionRole(subject, limit[0], tail, directive)
      if (role === "dish") return named
      if (role === "unknown") return all
      const predicate = tail.replace(/^(?:他の|ほかの)?(?:食材|食べ物|食品|料理|メニュー)/, "")
      effect = front && !editsClaim(predicate) ? front : predicateEffect(predicate, front)
    } else if (inverse && /^も/.test(tail)) return all
    else {
      // Two predicates, two objects. Xだけ残して他は撤回 and Xだけ撤回して
      // 他は残す agree internally, but affect opposite sets.
      // 他の料理に変更 introduces a substitute, not the remaining claims.
      const rest = !inverse && !substitute.test(tail) && tail.match(others)
      if (rest) {
        const first = tail.slice(0, rest.index)
        const second = predicateEffect(tail.slice(rest.index! + rest[0].length))
        effect = predicateEffect(first, front)
        if (second === "unknown" || second === effect) return undecided
      } else effect = predicateEffect(tail, front)
    }
    if (effect === "unknown") return undecided
    if ((effect === "change") !== inverse) return named
    if (mentionedFoods(tail.replace(others, " ")).size) return undecided
    const retained = plainDeclaration("allergy", subject.replace(/(?:の)?(?:アレルギー|アレルゲン|苦手)$/, ""))?.names
    if (!retained) return undecided
    // A class covers its members, never the reverse. Do not use the symmetric
    // conflict expansion here: excluding shrimp cannot exempt all shellfish.
    const except = new Set(retained)
    for (const [family, ...members] of families) {
      if (retained.has(family)) for (const member of members) except.add(member)
    }
    // A count of remaining records may fit just the named category. Resolve
    // it against the deduplicated declarations, not the order of the lines.
    const remainderCount = total ? total - retained.size : quantified ? undefined : recordCount(tail)
    return { ...all, except, remainderCount, anchor: global && !remainderCount ? undefined : except }
  }
  if (/(?:含[めむみ]|ふく[めむみ]).{0,12}(?:全て|すべて|全部|一部)/.test(text)) return all
  if (directive) {
    // 「卵の申告を全て撤回」 is still a named withdrawal. Conversely an
    // inclusive example, or an unknown subset, cannot clear a sibling.
    const single = text.match(/^(.{1,80}?)の(?:アレルギー|苦手)?(?:申告|登録|項目|件)[はをも]?(?:全て|すべて|全部|一切)/)
    if (single && plainDeclaration("allergy", single[1])) return named
    if (allClaims.test(text) || /含[むめみ]|ふく[むめみ]|一部|など|ほか|他の|等|全体|全部|全て|すべて/.test(text)) return all
  }
  return named
}

// An alternative, reported example or sentence-wide qualification is not a
// sequence of assertions. Keep it whole, including for the residual veto pass.
const alternative = /(?:アレルギー|苦手|嫌い|[)」』】])(?:です)?か(?:[、,?。]|$)|または|又は|あるいは|もしくは|どちら(?!も|でも)|いずれか|[、,]\s*(?:かどうか|か否か|かもしれ|とは|という|ではな|ではあり|じゃな|と聞|と書|とのこと|はどちらも)/
const speculative = /たぶん|多分|おそらく|恐らく|もしかしたら|ひょっとしたら|例文|一例|記載例|という例|とは断言|というわけでは|というのは(?:誤|間違)|誤記/
const suspended = /[、,]\s*(?:(?:いずれも|どちらも|両方とも|全て|すべて|上記は?)\s*)?(?:申告[はが]?)?(?:本人に(?:は)?)?(?:未(?:確認|回答|確定|定)|保留|不明|(?:後日)?確認(?:中|待ち|予定|します)|なし|ありません|否定します)(?:です)?(?:[。.]?$|\s*[、,])/
const notAsserted = (s: string) => alternative.test(s) || speculative.test(s) || suspended.test(s)

// Bind modality to its subject BEFORE accepting a separator. A collective
// refers to the declarations, not to the last field; a named or category
// topic is narrower. A question supplies no positive or negative evidence.
const conjecture = /^(?:たぶん|多分|おそらく|恐らく|もしか(?:すると|したら)|ひょっとしたら)[、,\s]*/
const collective = /双方|どちら(?:の|も)|いずれ(?:の|も)|両(?:者|項目|区分|方)|上記|下記|前述|直前|以下|以上|次の|これら|まとめて|全て|すべて|全部|全件|[1-9一二三四五六七八九十](?:件|品|点|つ|項目|種類)/
const verification = /(?:合って(?:い)?(?:ます|る)|あって(?:い)?(?:ます|る)|正し(?:い|く)|間違い(?:は|が)?(?:な[いく]|ありません)|よろし[いく]|宜し[いく]|良い|いい)(?:です|でしょう|ですでしょう)?か[?。.!]*$/
// A missing answer is not an active check. Match the process (waiting for
// a reply, or not yet able to ask), not just the word 回答 or a negation.
const replyWait = /[おご]?(?:返事|返信|返答|回答|確認)を?(?:待ち|(?:お待ちして|待って)(?:い(?:ます|る)|おります))/
const awaiting = new RegExp(`${replyWait.source}|(?:確認(?:が|は)?(?:でき|取れ)|聞け|伺え)(?:て(?:い|おり)?)?(?:ません|ない)`)
const confirming = /再?確認(?:中|を?して(?:い(?:る|ます)|おります))/
const pending = new RegExp(`未(?:確認|確定|定)|保留|確認(?:待ち|予定|します)|再確認|要確認|確認が必要|${confirming.source}|${awaiting.source}`)
// Only a complete, explicitly non-dietary topic can exempt a reply from review.
const bookingReply = new RegExp(`^(?:お?座?席|個室|予約(?:日時|時間|人数)?|人数|(?:来店|到着|お?電話|ご?連絡)の?(?:時刻|時間帯?|日時))(?:の件|について|に関して)?[はがも]?(?:ご?本人(?:の|からの?))?${replyWait.source}(?:です)?[。.]?$`)
const instead = /(?:では|で|じゃ)なく(?:て)?/
function scopeOperator(value: string) {
  const body = value.replace(/[\s、,]/g, "")
  if (body.length > 180 || /[「『"“]|かどうか|か否か|以外|除き|のうち|の中で/.test(body) || /誤記/.test(body) && !/上記|下記|次の|この/.test(body) ||
      foodAction(body.replace(/食材/g, "")) || logistics.test(body)) return
  const group = collective.test(body)
  if (!group && /電話|メール/.test(body)) return
  const question = verification.test(body) || group && /(?:[?]|(?:です|ます|でしょう)か[。.]?)$/.test(body)
  if (!question && !group && !/申告|登録|項目|記載/.test(body)) return
  if (mentionedFoods(body).size) return question ? "named-question" : undefined
  if (question || group && /かもしれ|可能性|推測/.test(body)) return "question"
  if (group && missingAnswer.test(body)) return "missing"
  if (pending.test(body)) return "review"
  if (editsClaim(body) && !onlyItem.test(body)) return recordEffect(body) === "keep" ? "keep" : "review"
}

function continues(left: string, right: string) {
  if (!right || /[。.!?]$/.test(left) || left.length > 160) return false
  if (conjecture.test(left) && !left.replace(conjecture, "")) return true
  if (/^(?:または|又は|あるいは|もしくは)/.test(right)) return true
  if (/^(?:では|で|じゃ)なく/.test(right) || /(?:では|で|じゃ)なくて?$/.test(left)) return true
  if (noteHeading(right)) return false
  const topic = left.replace(/\s/g, "")
  if (/^(?:お?電話|ご?連絡|メール)[はを]$/.test(topic) && contactHour.test(right)) return true
  if (collective.test(topic) && /(?:は|を|も|で|について|現在|とも)$/.test(topic) &&
      (pending.test(right) || verification.test(right) || editsClaim(right))) return true
  if (!/(?:は|を|が|も|について|に関して)$/.test(topic)) return false
  const head = topic.replace(/(?:の申告|の登録|について|に関して)?[はがもを]?$/, "")
  if (verification.test(right) && /(?:の欄|の項目|の件|について|の申告|だけ|のみ)$/.test(head)) return true
  return !!plainDeclaration("allergy", head) || !!plainDeclaration(undefined, head) ||
    /^(?:アレルギー|アレルゲン|苦手|嫌い)(?:の申告)?$/.test(head)
}

// A repair must have a whole, known source item. The right side must in
// turn be a complete affirmation; it is never mined for a food substring.
function correctedItem(value: string, kind?: DietaryKind) {
  const split = value.match(instead)
  if (!split || split.index! > 100) return
  const from = value.slice(0, split.index).replace(correctionIntro, "").replace(/[、,\s。]+$/, "")
  const prior = plainDeclaration(kind, from) ?? plainDeclaration("allergy", from)
  if (!prior || prior.items.length !== 1) return
  const to = value.slice(split.index! + split[0].length).replace(/^[、,\s]+/, "").replace(/[。.!]+$/, "")
  const explicit = plainDeclaration(undefined, from)?.kind ?? kind
  const item = to.replace(/(?:です|でございます)$/, "")
  const affirmative = item !== to || !!plainDeclaration(undefined, to)
  return { prior, explicit, item, affirmative }
}

// These are candidate boundaries, not a split on punctuation. Offsets always
// refer to the unnormalised source. The same heading parser and whole-food
// recogniser are used again below before ANY candidate can become a label.
function statements(text: string, atom: NoteAtom, breaks: Break[], inherited?: DietaryKind): NoteAtom[] {
  if (!breaks.length || !inherited && !kinds.some(k => mentions(k, atom.value))) return [atom]
  const span = (start: number, end: number) => ({ start, end, value: text.slice(start, end).trim().normalize("NFKC") })
  const edges = breaks.filter(({ end, next }) => {
    if (end <= atom.start || next >= atom.end) return false
    // Do not separate a heading from its answer or a count from its guest.
    const left = text.slice(Math.max(atom.start, end - 32), end).normalize("NFKC")
    const right = text.slice(next, next + 40).normalize("NFKC")
    if (/[:】]$|(?:^|[、,\s])Q[.:・-]$|(?:\d|[一二三四五六七八九十])(?:名様?|人)(?:だけ|のみ)?[はがの]?$|もう$|(?:のうち|の中で)$/.test(left) || /^[:。!]/.test(right)) return false
    // Slash and middle dot are normally list punctuation, not assertions.
    return !/[・･/／]/.test(text.slice(end, next)) || !!noteHeading(right)
  })
  if (!edges.length) return [atom]
  const units: NoteAtom[] = []
  for (const [i, { end }] of [...edges, { end: atom.end }].entries()) {
    const item = span(i ? edges[i - 1].next : atom.start, end)
    const last = units.at(-1)
    if (last && continues(last.value, item.value)) units[units.length - 1] = span(last.start, end)
    else units.push(item)
  }
  const parts = units.map((item, i) => {
    const header = noteHeading(item.value)
    const body = header?.value ?? item.value
    const kind = header ? header.kind === "request" ? undefined : header.kind : !i ? inherited : undefined
    const explicit = kinds.some(k => mentions(k, body))
    const plain = plainDeclaration(kind, body.replace(answerPrefix, ""))
    const bare = !header && !explicit && !!plainDeclaration("allergy", body)
    const named = mentionedFoods(body).size > 0
    const declaration = !!plain || !!kind && !!body || explicit && (named || statusAnswer(body) || editsClaim(body) || uncommitted(body))
    const booking = bookingArrangement(body) || nonFoodDislike.test(body) && !named && !cooking(body) && !withdrawal.test(body)
    const operator = scopeOperator(body)
    const repair = correctedItem(body, kind)
    const tentative = conjecture.test(body)
    const openTopic = collective.test(body) && /(?:は|を|も|で|について|とも)$/.test(body)
    const rule = !!operator || openTopic || !!repair || tentative || !bare && (named && (foodAction(body) || statusAnswer(body) || claimRecord.test(body) || /料理|コース/.test(body) || namedPredicate(body)) ||
      editsClaim(body) && !booking && !/^(?:訂正|修正|変更)$/.test(body))
    const modified = body.match(/^([^()]{1,80})\(.+\)[。.!]?$/)
    const annotated = !!modified && !explicit && !!plainDeclaration("allergy", modified[1])
    return { ...item, header, kind, plain, bare, declaration, booking, rule, named, annotated, operator, repair, tentative, startsList: false }
  })
  // A typed, complete field followed by a question in another category is
  // not an either/or list. A shared predicate or dangling noun is different.
  const scopedQuestion = parts.some((p, i) => i > 0 && p.named && /(?:アレルギー|苦手|嫌い)ですか[?。]?$/.test(p.value) &&
    parts[i - 1].kind && parts[i - 1].plain && !mentions(parts[i - 1].kind!, p.value))
  if (notAsserted(atom.value) && !scopedQuestion && !parts.some(p => p.operator || p.repair || p.tentative ||
      p.named && pending.test(p.value) && /(?:は|を|について)\s*[、,]/.test(p.value))) return [atom]
  // Without a candidate (or a new field), let the existing predicate pass
  // handle parallel edits, shared verbs and selectors as a single unit.
  if (!parts.some(p => p.plain || p.kind)) return [atom]
  for (let i = parts.length - 2; i >= 0; i--) {
    const next = parts[i + 1]
    parts[i].startsList = parts[i].bare && !next.header && (!!next.plain || next.startsList)
  }
  const result: NoteAtom[] = []
  let first = 0
  let listKind: DietaryKind | undefined
  for (let i = 1; i < parts.length; i++) {
    const left = parts[i - 1], right = parts[i], head = parts[first]
    const field = listKind ?? head.kind
    const claim = !!field || head.declaration || head.startsList && left.declaration
    // A parenthesised item in a typed list retains its field, not the field
    // of a neighbouring declaration. Never parse the contents as new items.
    if (field && !right.header && (right.annotated || (left.annotated || checkingItem(left.header?.value ?? left.value, field)) && right.bare)) {
      result.push({ ...span(head.start, left.end), listKind })
      listKind = field
      first = i
      continue
    }
    // Plain nouns belong to the current field, or to a following shared
    // predicate (卵、乳アレルギー). Do not move the last noun to a new field.
    if (right.bare && (field || !right.startsList)) continue
    if (left.startsList && !field) continue
    const unbound = !right.named && (sharedUse.test(right.value) && preparationResource.test(right.value) ||
      editsClaim(right.value) || /^(?:ただし|但し)|間違い|勘違い/.test(right.value) || result.length > 0 && foodAction(right.value))
    // A proviso with an omitted subject must not borrow the last heading.
    // Keep corrections/counts and open continuations together for concernTarget.
    const nextClaim = right.declaration || right.startsList
    if (!right.header && !right.operator && !head.operator && !(claim && (nextClaim || right.booking || right.rule || unbound) ||
        nextClaim && (head.booking || head.rule))) continue
    if (!head.header?.value && head.header && head.header.kind !== "request" || /(?:なら|れば|とき|場合|ではなく|でなく|だけでなく|について|という|のは|のうち|確認のため)$/.test(left.value)) continue
    result.push({ ...span(head.start, left.end), listKind })
    listKind = undefined
    first = i
  }
  if (!first) return [atom]
  result.push({ ...span(parts[first].start, atom.end), listKind })
  return result
}

const checking = new RegExp(`^(.{1,100}?)(?:について|[はがを(])?(?:現在|ただいま|只今|まだ)?(?:ご?本人(?:には?|へ|の|からの?))?(?:まだ)?(?:${confirming.source}|保留中?|${awaiting.source})(?:です)?\\)?[。.]?$`)
// Active verification of a specifically named item and field merits only a
// pointer. Questions, speculation, missing answers and unverified items do not.
function checkingItem(value: string, kind?: DietaryKind) {
  const body = value.replace(/[、,\s]/g, "")
  const match = body.match(checking)
  return !!match && !!plainDeclaration(kind, match[1])
}

// Keep the evidence at its source position until references on both sides
// are known. A correction is one record (including its review marker), not
// two food declarations. Never turn a proposed answer into a declaration.
type Repair = NonNullable<ReturnType<typeof correctedItem>>
type RecordSpan = { start: number; end: number; kind?: DietaryKind; claim?: Declaration; repair?: Repair }
type Reference = { at: number; value: string; review: boolean; fields: DietaryKind[]; names?: Set<string>; list: boolean }

function bindReferences(text: string, records: RecordSpan[], refs: Reference[]) {
  const omitted = new Set<RecordSpan>()
  const warnings = new Set<DietaryKind>()
  const disputed = { allergy: new Set<string>(), dislikes: new Set<string>() }
  for (const ref of refs) {
    const { value, fields, names, at } = ref
    const count = recordCount(value.replace(/([\d一二三四五六七八九十])(?:点|つ|品|種類)/g, "$1件")) ??
      (/両方|双方|どちら|両者|両項目/.test(value) ? 2 : undefined)
    const global = !count && !names && !ref.list && allClaims.test(value)
    const eligible = fields.length ? records.filter(r => r.kind && fields.includes(r.kind)) : records
    // A fronted instruction points forward even if a separate statement
    // precedes it. Never fill a short count from across the instruction.
    const forward = /次の|下記|以下|直後/.test(value) || !ref.list && !(count && /上記|直前|前述/.test(value)) &&
      !eligible.some(r => r.end <= at)
    const connected = !count && !global && !names && /まとめて|上記|次の|以下|下記|これら/.test(value)
    let remaining = count ?? Infinity
    let edge = at, grouped = false
    for (let i = 0; i < eligible.length && remaining; i++) {
      const record = eligible[forward ? i : eligible.length - i - 1]
      if (!global && (forward ? record.start <= at : record.end > at)) continue
      // A question carried by the last entry can reach its connected list,
      // but not a completed sentence, an instruction, or a different topic.
      if (ref.list && (/[。.!！?？]$/.test(text.slice(record.start, record.end).trim()) ||
          !/^[、､,，・･/／\s]*$/.test(text.slice(record.end, edge)))) break
      if (connected && edge !== at) {
        const gap = forward ? text.slice(edge - 1, record.start) : text.slice(record.end - 1, edge)
        // A collective may itself follow two full sentences. Once the
        // adjacent list is established, stop at its outer sentence boundary.
        if (/[。.!！?？]/.test(gap) && grouped) break
        grouped = true
      }
      edge = forward ? record.end : record.start
      if (names) {
        const keys = record.claim?.names ?? record.repair?.prior.names
        if (!keys || ![...keys].some(n => names.has(n))) continue
        if (record.claim) {
          record.claim.omit ??= new Set()
          for (const n of keys) if (names.has(n)) record.claim.omit.add(n)
          continue
        }
      }
      omitted.add(record)
      if (ref.review && record.kind) {
        warnings.add(record.kind)
        // A repetition or spelling variant is not independent evidence.
        for (const name of record.claim?.names ?? []) disputed[record.kind].add(name)
      }
      remaining--
    }
  }
  return { warnings, omitted, disputed }
}

function excerpts(text: string) {
  const atoms = noteAtoms(text)
  if (!atoms || atoms.length > 256) {
    // No safe offsets: keep the source, never clip an unfinished qualification.
    const normalized = text.normalize("NFKC")
    return { allergy: allergyTerm.test(normalized) ? [review.allergy] : [], dislikes: dislikeTerm.test(normalized) ? [review.dislikes] : [] }
  }
  const records: RecordSpan[] = []
  const refs: Reference[] = []
  const listChecks: { kind: DietaryKind; names: Set<string> }[] = []
  const concerns: Concern[] = []
  const sharedRules: { resource: string; earlier: Declaration; concern: Concern }[] = []
  const plainClaims: Declaration[] = []
  for (let i = 0; i < atoms.length; i++) {
    const first = atoms[i], heading = noteHeading(first.value)
    const kind = heading?.kind === "request" ? undefined : heading?.kind ?? first.listKind
    let value = heading?.value ?? first.value
    if (kind && !value && atoms[i + 1] && !noteHeading(atoms[i + 1].value) &&
        (!heading?.question || answerPrefix.test(atoms[i + 1].value))) value = atoms[++i].value
    const answered = !heading?.question || answerPrefix.test(value)
    if (kind) value = value.replace(answerPrefix, "").trim()
    if (!value) continue
    const correction = correctedItem(value, kind)
    if (correction) {
      records.push({ start: first.start, end: atoms[i].end, kind: correction.explicit, repair: correction })
      continue
    }
    if (conjecture.test(value) || /^(?:前回|以前|過去|前の).{0,24}[「『“"]/.test(value)) {
      concerns.push({ kinds: kinds.filter(k => mentions(k, value)), names: mentionedFoods(value), notify: false })
      continue
    }
    // A check after a heading can be a sibling in that list or a reference
    // back to another field. Defer the fallback until both fields are known.
    if (!kind && checkingItem(value, "allergy") && i > 0) {
      const prior = atoms[i - 1], field = noteHeading(prior.value)?.kind ?? prior.listKind
      if (field && field !== "request" && !/[。.!?]/.test(prior.value) && !/[\r\n]/.test(text.slice(prior.end, first.start))) {
        listChecks.push({ kind: field, names: mentionedFoods(value) })
      }
    }
    // An introductory correction or count can be its own sentence. Keep
    // its scope, but never join across another heading or an unrelated note.
    const nextValue = atoms[i + 1]?.value
    if (nextValue && !noteHeading(nextValue)) {
      const head = value.replace(/[。.!]+$/, "")
      const prefix = claimDomain(head).text
      if ((!prefix || /^(?:です|訂正します|修正します|変更します)$/.test(prefix)) &&
          (onlyItem.test(nextValue) || exception.test(nextValue) || /^そのうち/.test(nextValue)) &&
          (claimSet.test(head) || /訂正|修正|変更/.test(head))) {
        value = head.replace(/です$/, "") + "、" + nextValue.replace(/^そのうち[、,]?/, "")
        i++
      } else if (pairedRemainder(head, nextValue)) {
        value = head + "、" + nextValue
        i++
      }
    }
    // Give a following selector a chance to complete a fronted edit before
    // deciding its scope. A field named in the body outranks the heading.
    // In a proposed list the final item can carry the question itself,
    // even on a new line. Do not detach its preceding items as assertions.
    const proposed = verification.test(value) && value.replace(verification, "").replace(/で$/, "").trimEnd().replace(/[、,]$/, "")
    const proposal = proposed && (plainDeclaration(kind, proposed) ?? plainDeclaration("allergy", proposed))
    const list = !!proposal && (!!kind || !plainClaims.some(c => [...c.names].some(n => proposal.names.has(n))))
    const operator = list ? "question" : scopeOperator(value)
    if (operator === "keep") continue
    if (operator) {
      const fields = list ? [] : kinds.filter(k => mentions(k, value))
      if (!list && !fields.length && kind && !allClaims.test(value)) fields.push(kind)
      const names = operator === "named-question" ? mentionedFoods(value) : undefined
      const linked = list || !fields.length && !names && !collective.test(value) && operator === "question"
      refs.push({ at: first.start, fields, names, list: linked, value, review: operator === "review" })
      continue
    }
    // A request supplies no category. It may nevertheless contain a whole
    // explicit declaration; a food name or dish preference alone cannot pass.
    const found = answered && plainDeclaration(kind, value)
    if (found) {
      const raw = text.slice(first.start, atoms[i].end)
      // Match the header against raw text, never slice at an NFKC offset.
      const excerpt = first.listKind ? (first.listKind === "allergy" ? "アレルギー：" : "苦手：") + raw :
        heading?.kind === "request" ? raw.match(requestField)?.[1] : raw
      if (excerpt && excerpt.length <= 320) {
        const claim = { ...found, excerpt }
        plainClaims.push(claim)
        records.push({ start: first.start, end: atoms[i].end, kind: found.kind, claim })
      }
      else concerns.push({ kinds: [found.kind], names: found.names, notify: true })
      continue
    }
    // Residual prose can qualify an earlier or later statement even across
    // another heading. Never attach its words to a dedicated field.
    if (bookingArrangement(value)) continue
    const clauses = notAsserted(value) ? [value] : concernClauses(value)
    for (let j = 0; j < clauses.length; j++) {
      const clause = clauses[j]
      // Parallel corrections may elide the first verb (Xだけに、Yだけに訂正).
      const next = clauses[j + 1]
      const sharedEdit = next && /(?:だけ|のみ)に$/.test(clause) && kinds.some(k => mentions(k, clause))
        ? next.match(/(?:だけ|のみ)に(訂正|修正|変更)/)?.[1] : undefined
      collectConcern(clause + (sharedEdit ?? ""), kind)
    }
  }

  function collectConcern(value: string, kind: DietaryKind | undefined) {
    if (bookingArrangement(value)) return
    // An unqualified confirmation changes no membership. Do not consume
    // a condition or a narrowing such as Xだけはそのまま as confirmation.
    if (confirmsRecord(value)) return
    const names = mentionedFoods(value)
    const subject = value.replace(nonFoodDislike, "").replace(allergyOffice, "")
    if (!names.size && (bookingProse.test(value) || subject !== value && !/[、,]/.test(value) && !preparationResource.test(value) && !withdrawal.test(value) ||
        /^(?:<[^>]{1,30}>)?[^、,。]{0,16}(?:装飾|印刷|表示)しない(?:<\/[^>]{1,30}>)?$/.test(value))) return
    const explicit = kinds.filter(k => mentions(k, subject))
    const proviso = /^(?:※\s*)?(?:ただし|但し)/.test(value)
    const directive = editsClaim(value) || proviso
    const target = concernTarget(value, names, directive)
    // Do not notify an incidental heading for a named retraction. A bare
    // category withdrawal, on the other hand, belongs to that heading.
    const useHeading = !proviso && !(directive && (target.names.size || allClaims.test(value)))
    const scope = explicit.length ? explicit : kind && useHeading ? [kind] : []
    const qualified = names.size > 0 && qualifiedAnswer(value)
    const pendingOnly = (statusAnswer(value) || notAsserted(value)) && !qualified && !checkingItem(value, kind)
    const scopedStatus = pendingOnly || (sharedUse.test(value) && preparationResource.test(value) && !names.size)
    // A generic request or an ambiguous category is not itself a diagnosis.
    // A qualified declaration, including an opaque labelled answer, needs a
    // pointer even if no simple claim has been made for the category.
    // A request heading supplies no category of its own. Apply the same
    // explicit-subject and status checks as for an unlabelled sentence.
    const notify = !directive && scope.length === 1 && !scopedStatus &&
      (kind ? !explicit.length || explicit.includes(kind) : names.size > 0 || /アナフィラキシー|不耐症/.test(value))
    const concern: Concern = { kinds: scope, ...target, notify }
    concerns.push(concern)
    // A later explicit proviso can identify the sole earlier declaration
    // behind a shared-use rule. A repeated utensil by itself proves nothing.
    const resource = value.match(preparationResource)?.[0]
    if (resource && !names.size && !scope.length && sharedUse.test(value) && plainClaims.length === 1 && plainClaims[0].names.size === 1) {
      sharedRules.push({ resource, earlier: plainClaims[0], concern })
    }
    if (resource && /^(?:※\s*)?(?:ただし|但し)/.test(value) && names.size) {
      for (const rule of sharedRules) {
        if (rule.resource === resource && [...rule.earlier.names].some(name => names.has(name))) rule.concern.names = names
      }
    }
  }

  const { warnings, omitted, disputed: blocked } = bindReferences(text, records, refs)
  const declarations: Declaration[] = []
  const repairs: Repair[] = []
  for (const record of records) {
    if (omitted.has(record)) continue
    const { claim, repair } = record
    if (repair) repairs.push(repair)
    if (claim) {
      if (claim.omit) for (const name of claim.omit) claim.names.delete(name)
      if (claim.names.size) declarations.push(claim)
    }
  }
  for (const check of listChecks) {
    if (!declarations.some(c => [...c.names].some(name => check.names.has(name)))) warnings.add(check.kind)
  }
  for (const { prior, explicit, item, affirmative } of repairs) {
    const fields = explicit ? [explicit] : kinds.filter(k => declarations.some(c => c.kind === k && [...prior.names].some(n => c.names.has(n))))
    for (const kind of fields) warnings.add(kind)
    concerns.push({ kinds: fields, names: prior.names, notify: false })
    const kind = fields[0]
    const changed = affirmative && fields.length === 1 && plainDeclaration(kind, item)
    if (changed && changed.items.length === 1) {
      const excerpt = (kind === "allergy" ? "アレルギー：" : "苦手：") + changed.items[0]
      declarations.push({ ...changed, excerpt })
    } else {
      // A repeated candidate replacement is no stronger than this repair.
      const disputed = mentionedFoods(item)
      if (disputed.size) concerns.push({ kinds: fields, names: disputed, notify: false })
    }
  }
  // Resolve conflicts by canonical food, not by line. Only the already
  // validated plain lists can yield surviving items; prose is never sliced.
  const declared = { allergy: new Set<string>(), dislikes: new Set<string>() }
  for (const claim of declarations) for (const name of claim.names) declared[claim.kind].add(name)
  for (const name of declared.allergy) {
    if (declared.dislikes.has(name)) for (const kind of kinds) blocked[kind].add(name)
  }
  for (const concern of concerns) {
    if (concern.notify) for (const kind of concern.kinds) warnings.add(kind)
    // A local edit such as 卵だけに訂正 belongs to the list containing 卵.
    // Bind after collecting all declarations, independently of line order.
    const anchor = concern.anchor
    const anchors = anchor && !concern.kinds.length
      ? kinds.filter(kind => [...declared[kind]].some(name => anchor.has(name))) : []
    const local = !concern.remainderCount || anchors.reduce((n, kind) =>
      n + [...declared[kind]].filter(name => !concern.except?.has(name)).length, 0) === concern.remainderCount
    for (const kind of kinds) {
      if (local && anchors.length && !anchors.includes(kind)) continue
      // An explicit food outranks proximity or heading. Otherwise keep an
      // explicit category's scope; a truly unbound condition can affect both.
      if (!concern.names.size && concern.kinds.length && !concern.kinds.includes(kind)) continue
      for (const name of declared[kind]) {
        if (concern.except?.has(name) || concern.names.size && !concern.names.has(name)) continue
        blocked[kind].add(name)
        if (concern.names.size && concern.kinds.length === 1) warnings.add(concern.kinds[0])
      }
    }
  }
  function labels(kind: DietaryKind) {
    const result = warnings.has(kind) || blocked[kind].size ? [review[kind]] : []
    const seen = new Set(blocked[kind])
    for (const claim of declarations) {
      if (claim.kind !== kind || [...claim.names].every(name => seen.has(name))) continue
      const fresh = claim.items.filter(item => {
        const key = foodNames.get(foldFood(item))!
        if (claim.omit?.has(key) || seen.has(key)) return false
        seen.add(key)
        return true
      })
      if (fresh.length === claim.items.length) result.push(claim.excerpt)
      else {
        // Filtering a list must not replace a surviving half-width name by
        // its comparison spelling. Only restore exact, validated whole tokens.
        const raw = claim.excerpt.match(/[ｦ-ﾟ]+/g) ?? []
        const items = fresh.map(food => raw.find(token => token.normalize("NFKC") === food) ?? food)
        result.push((kind === "allergy" ? "アレルギー：" : "苦手：") + items.join("、"))
      }
    }
    return result
  }
  return { allergy: labels("allergy"), dislikes: labels("dislikes") }
}
const append = (existing: unknown, next: string, separator = "\n") => {
  const prior = typeof existing === "string" ? existing : ""
  return next ? prior ? prior + separator + next : next : prior
}

export function appendCavacavaToretaMemo(item: Row, target: Pick<ToretaMemoTarget, "id">, memo?: Memo, allowSnapshotFallback = true): Row {
  // Assert the already-projected row's binding, including the readonly gate on native rows.
  if (item.toreta_readonly !== true || !validId(target.id) || !obj(item.toreta_detail) ||
      item.toreta_detail.toreta_id !== target.id || (item.source === "toreta" && item.id !== target.id)) return item
  const raw = memo?.state === "captured" ? memo.text : null
  const previous = item.toreta_detail.remarks_text
  const unavailable = memo?.state === "over-limit" ? "トレタ備考：同期データの上限超過・全文未確認（台帳で要確認）"
    : "トレタ備考：未取得（台帳で要確認）"
  const originalLabel = raw !== null
    ? raw === "" ? "トレタ備考：同期時に空欄（最新は台帳で要確認）" : "トレタ備考（原文・要確認）\n" + raw
    : allowSnapshotFallback && typeof previous === "string" && previous.trim()
    ? (memo?.state === "over-limit" ? unavailable + "\n" : "") + "トレタ備考（前回／明細未確認）\n" + previous
    : unavailable
  const { allergy, dislikes } = raw ? excerpts(raw) : { allergy: [], dislikes: [] }
  const priorAllergy = typeof item.allergy_label === "string" && noAllergy.test(item.allergy_label.trim())
    ? "Mトーク記載：" + item.allergy_label : item.allergy_label
  const tagged = (parts: string[]) => parts.length ? "トレタ記載（要確認）：" + parts.join("\n") : ""
  return {
    ...item,
    // On failure, leave the exact already-authorized same-row ledger untouched.
    toreta_detail: raw === null ? item.toreta_detail : { ...item.toreta_detail, remarks_text: raw },
    allergy_label: append(priorAllergy, tagged(allergy)),
    dislikes_label: append(item.dislikes_label, tagged(dislikes)),
    // Keep the already-serialized mail/manual/request content as-is and append a source-labeled block.
    request_note_label: append(item.request_note_label, originalLabel, "\n\n"),
  }
}
