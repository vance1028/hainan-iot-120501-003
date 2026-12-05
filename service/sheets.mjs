import { fail } from './errors.mjs'

/**
 * 修缮岗拿到的放样单只允许包含已证梁位（所有合法对齐共识且覆盖充分）。
 * 单子一旦签收即冻结；后来补证若推翻原范围，不能静默替换已被领走的版本，
 * 必须登记争议并由现场做实际回收或改标，再换发新版本。
 */

export function issueSheet(state, body) {
  const { at, crew, bays, surveyId, stand } = body
  const assembly = state.assemblies?.at(-1)
  if (!assembly) fail(409, 'no-assembly', '还没有拼合结论，不能发放样单')
  const deliverable = new Set(assembly.deliverable)
  const refused = bays.filter(bay => !deliverable.has(bay))
  if (refused.length) {
    fail(409, 'range-not-proven',
      `梁位 ${refused.join('、')} 尚未在所有合法对齐中达成共识，禁止写入放样单`,
      { refused, proven: assembly.deliverable })
  }
  const sheet = {
    id: `sheet-${++state.counters.sheet}`,
    surveyId: surveyId ?? null,
    crew,
    stand: stand ?? state.venue.stand?.id ?? null,
    bays: [...bays],
    issuedAt: at,
    status: 'issued',
    versions: [{ version: 1, at, bays: [...bays], basis: assembly.deliverable }],
    signedAt: null,
    returnedAt: null,
    history: [{ at, event: 'issued', bays: [...bays] }],
  }
  state.sheets.push(sheet)
  state.ledger.push({ at, event: 'sheet-issued', sheetId: sheet.id, crew, bays })
  return sheet
}

export function signSheet(state, body) {
  const sheet = findSheet(state, body.sheetId)
  if (sheet.status !== 'issued') fail(409, 'sheet-not-issuable', `放样单状态 ${sheet.status}，不能签收`)
  sheet.status = 'signed'
  sheet.signedAt = body.at
  sheet.history.push({ at: body.at, event: 'signed', crew: body.crew })
  state.ledger.push({ at: body.at, event: 'sheet-signed', sheetId: sheet.id })
  return sheet
}

/** 修缮岗用完归还实体标记，台架才能释放给第二队。 */
export function returnSheet(state, body) {
  const sheet = findSheet(state, body.sheetId)
  if (sheet.status !== 'signed') fail(409, 'sheet-not-signed', '只有已签收的单子能归还')
  sheet.status = 'returned'
  sheet.returnedAt = body.at
  sheet.history.push({ at: body.at, event: 'returned', crew: body.crew })
  state.ledger.push({ at: body.at, event: 'sheet-returned', sheetId: sheet.id })
  return sheet
}

/**
 * 补证显示原确定范围有误：登记争议。已被领走的单子保持原样可追溯，
 * 现场必须实际回收（return）或改标（re-mark），之后才能换发。
 */
export function disputeSheet(state, body) {
  const sheet = findSheet(state, body.sheetId)
  if (sheet.status === 'superseded') fail(409, 'already-superseded', '该单已被换发')
  sheet.status = 'disputed'
  sheet.history.push({
    at: body.at,
    event: 'disputed',
    reason: body.reason,
    evidenceRequest: body.requestId ?? null,
  })
  state.ledger.push({ at: body.at, event: 'sheet-disputed', sheetId: sheet.id, reason: body.reason })
  return sheet
}

export function remarkSheet(state, body) {
  const sheet = findSheet(state, body.sheetId)
  if (sheet.status !== 'disputed') {
    fail(409, 'not-disputed', '只有争议中的单子可以登记改标')
  }
  sheet.history.push({ at: body.at, event: 're-marked', marker: body.marker, note: body.note ?? '' })
  sheet.status = 'returned'
  sheet.returnedAt = body.at
  state.ledger.push({ at: body.at, event: 'sheet-remarked', sheetId: sheet.id, marker: body.marker })
  return sheet
}

export function reissueSheet(state, body) {
  const old = findSheet(state, body.sheetId)
  if (!['returned', 'disputed'].includes(old.status) ||
      (old.status === 'disputed' && !old.history.some(event => event.event === 're-marked'))) {
    fail(409, 'cannot-reissue', '原单未回收或未改标，禁止换发；已领走的版本不能静默替换')
  }
  const assembly = state.assemblies.at(-1)
  const refused = body.bays.filter(bay => !assembly.deliverable.includes(bay))
  if (refused.length) fail(409, 'range-not-proven', `新范围仍含未证梁位 ${refused.join('、')}`)
  old.status = 'superseded'
  old.history.push({ at: body.at, event: 'superseded-by', replacementCrew: body.crew })
  const replacement = {
    id: `sheet-${++state.counters.sheet}`,
    surveyId: old.surveyId,
    crew: body.crew,
    stand: old.stand,
    bays: [...body.bays],
    issuedAt: body.at,
    status: 'issued',
    versions: [{ version: 1, at: body.at, bays: [...body.bays], basis: assembly.deliverable }],
    signedAt: null,
    returnedAt: null,
    supersedes: old.id,
    history: [{ at: body.at, event: 'issued', bays: [...body.bays], supersedes: old.id }],
  }
  state.sheets.push(replacement)
  state.ledger.push({ at: body.at, event: 'sheet-reissued', oldId: old.id, newId: replacement.id })
  return replacement
}

export function reviewSheets(state, query = {}) {
  return state.sheets
    .filter(sheet => !query.crew || sheet.crew === query.crew)
    .filter(sheet => !query.bay || sheet.bays.includes(query.bay))
    .map(sheet => ({ ...sheet }))
}

function findSheet(state, id) {
  const sheet = state.sheets.find(candidate => candidate.id === id)
  if (!sheet) fail(404, 'unknown-sheet', `放样单 ${id} 不存在`)
  return sheet
}
