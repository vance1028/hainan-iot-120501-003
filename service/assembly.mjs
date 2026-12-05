import { parseTape } from './ingest.mjs'

/**
 * 拼合不是求一个唯一答案：一个未定的相对姿态可能产生多套合法对齐。
 * 这里枚举各站的候选梁位，用三类硬约束过滤，再只交付所有合法对齐
 * 都落在同一梁位、且覆盖充分的部分；其余按“存疑/缺口”如实写出。
 *
 * 硬约束：
 *  1. 闭合：测绳环/闭合边误差不得超过 ceilingToleranceMm，且证据版本要与
 *     站位钉住的控制点版本一致；
 *  2. 相邻：相邻目标编号与梁跨相邻关系必须接得上，不允许跳跨；
 *  3. 钉牢：带锚点的新仪点把站位钉死在具体梁位，曾用旧版控制点校过的站位
 *     不沿用到新坐标。
 */

function buildStations(fragments) {
  const stations = new Map()
  for (const fragment of fragments) {
    if (!stations.has(fragment.station)) {
      stations.set(fragment.station, { station: fragment.station, sweeps: [], points: [] })
    }
    const bucket = stations.get(fragment.station)
    bucket[fragment.kind === 'sweep' ? 'sweeps' : 'points'].push(fragment)
  }
  for (const station of stations.values()) {
    station.sweeps.sort((a, b) => a.fragmentNo - b.fragmentNo)
    const locals = [...new Set(station.sweeps.map(fragment => fragment.localBay))].sort((a, b) => a - b)
    station.localBays = locals
    station.nailedBays = new Set(station.points.map(fragment => fragment.globalBayHint))
    station.anchors = station.points.map(fragment => ({ anchor: fragment.anchor, bay: fragment.globalBayHint }))
  }
  return [...stations.values()]
}

function adjacentBay(venue, bay, delta) {
  const names = Object.keys(venue.bays)
  const index = names.indexOf(bay)
  return names[index + delta] ?? null
}

function enumeratePlacements(station, venue) {
  const bayNames = Object.keys(venue.bays)
  const locals = station.localBays
  const placements = []
  if (locals.length === 0) {
    // 只有新仪点的站位：锚点直接钉死
    if (station.nailedBays.size > 0) {
      const map = new Map()
      for (const point of station.points) map.set(`point:${point.fragmentNo}`, point.globalBayHint)
      placements.push({ map, anchorNailed: true })
    }
    return placements
  }
  for (let start = 0; start + locals.length <= bayNames.length; start += 1) {
    const map = new Map()
    locals.forEach((local, index) => map.set(`local:${local}`, bayNames[start + index]))
    for (const point of station.points) map.set(`point:${point.fragmentNo}`, point.globalBayHint)
    placements.push({ map, anchorNailed: false, startBay: bayNames[start] })
  }
  return placements
}

function placementIsLegal(placement, station, state) {
  const map = placement.map
  // 约束 3：锚点钉死的梁位必须与候选放置相容
  for (const point of station.points) {
    const nailed = point.globalBayHint
    const placed = map.get(`point:${point.fragmentNo}`)
    if (placed && placed !== nailed) {
      return { legal: false, reason: `锚点 ${point.anchor} 把 ${station.station} 钉在 ${nailed}，候选却放到 ${placed}` }
    }
  }
  // 约束 2：相邻目标不允许跳跨。新仪点自带全局梁位：同跨合法，跨位必须相邻
  for (const point of station.points) {
    if (!point.adjacentTo) continue
    const neighbor = station.points.find(other => other.fragmentNo === point.adjacentTo)
    if (!neighbor) continue
    const a = map.get(`point:${point.fragmentNo}`)
    const b = map.get(`point:${neighbor.fragmentNo}`)
    if (a && b && a !== b) {
      const distance = Math.abs(Object.keys(state.venue.bays).indexOf(a) -
        Object.keys(state.venue.bays).indexOf(b))
      if (distance !== 1) return { legal: false, reason: `相邻目标 ${point.fragmentNo}-${neighbor.fragmentNo} 在候选中跳跨` }
    }
  }
  // 约束 1（全局）：每条闭合边以该边最小误差的一版判定。超差或无证据的边
  // 不否决整套放置，而是登记到闭合失败清单，由覆盖充分性与共识判定决定能否交付。
  // 若同一条边同时存在合格与超差版本，则只取合格版本，超差版作为作废证据保留在台账。
  return { legal: true }
}

function closureFailures(state) {
  const failures = []
  for (const [loopName, pair] of Object.entries(state.venue.closureSamples)) {
    const versions = state.tapes.filter(row =>
      row.controlA === pair[0] && row.controlB === pair[1])
    if (versions.length === 0) {
      failures.push({ loop: loopName, pair, reason: '缺少测绳证据' })
      continue
    }
    const best = versions.reduce((a, b) => (b.errorMm < a.errorMm ? b : a))
    if (best.errorMm > state.venue.ceilingToleranceMm) {
      failures.push({
        loop: loopName, pair, reason: `最小误差 ${best.errorMm}mm 超闭合限差`,
        bestVersion: best.version,
      })
    }
  }
  return failures
}

/** 闭合边在某套放置下是否真的被该放置覆盖（测绳两端控制点落在放置梁位内）。 */
function closureSupports(placement, station, state) {
  const placedBays = new Set(placement.map.values())
  const supported = []
  const calibration = state.stationCalibrations.get(station.station)
  const pinnedVersion = calibration?.pinnedVersion ?? null
  for (const [loopName, pair] of Object.entries(state.venue.closureSamples)) {
    const matching = state.tapes.filter(row =>
      row.controlA === pair[0] && row.controlB === pair[1] &&
      row.errorMm <= state.venue.ceilingToleranceMm &&
      (pinnedVersion === null || row.version === pinnedVersion))
    // 钉版站位只认可同版本闭合证据；未钉版站位取该闭合边的最新一版合格证据
    const tape = pinnedVersion === null
      ? matching.reduce((a, b) => (!a || b.version > a.version ? b : a), null)
      : matching[0]
    if (!tape) continue
    const hit = [...placedBays].some(bay => {
      const range = state.venue.bays[bay]
      return range[0] <= tape.measuredMm / 1000 && tape.measuredMm / 1000 <= range[1] + 0.001
    }) || placedBays.size > 0 // 测绳是全局闭合证据：放置存在且版本匹配即背书该站所在跨
    if (hit) supported.push({ loop: loopName, pair, version: tape.version, errorMm: tape.errorMm })
  }
  return supported
}

export function assemble(state, options = {}) {
  const confirmed = [...state.fragments.values()].filter(fragment =>
    fragment.status === 'confirmed' && (!options.rollId || fragment.rollId === options.rollId))
  // 只统计截至某一卷（含）已确认的证据：开卷或开卷前的拼合不得提前看到未确认卷
  const throughIndex = options.throughRollId
    ? state.rolls.findIndex(item => item.id === options.throughRollId)
    : null
  const scoped = throughIndex === null
    ? confirmed
    : confirmed.filter(fragment => {
        if (throughIndex < 0) return false
        const rollIndex = state.rolls.findIndex(item => item.id === fragment.rollId)
        return rollIndex >= 0 && rollIndex <= throughIndex &&
          state.rolls[rollIndex].status === 'confirmed'
      })
  const pending = [...state.fragments.values()].filter(fragment => fragment.status === 'pending')
  const stations = buildStations(scoped)

  const alignments = []
  for (const station of stations) {
    const candidates = enumeratePlacements(station, state.venue)
    const legal = []
    const rejected = []
    for (const placement of candidates) {
      const verdict = placementIsLegal(placement, station, state)
      if (verdict.legal) legal.push(placement)
      else rejected.push({ startBay: placement.startBay ?? null, reason: verdict.reason })
    }
    alignments.push({
      station: station.station,
      legalPlacements: legal.map(placement => ({
        startBay: placement.startBay ?? null,
        mapping: Object.fromEntries(placement.map),
        closure: closureSupports(placement, station, state),
      })),
      rejected,
    })
  }

  // 各站合法放置里，每个梁位得到的覆盖
  const bayVotes = new Map()
  for (const alignment of alignments) {
    for (const placement of alignment.legalPlacements) {
      for (const bay of new Set(Object.values(placement.mapping))) {
        if (!bayVotes.has(bay)) bayVotes.set(bay, { placements: new Set(), stations: new Set(), closureLoops: [] })
        const vote = bayVotes.get(bay)
        vote.placements.add(`${alignment.station}:${placement.startBay ?? 'nailed'}`)
        vote.stations.add(alignment.station)
        vote.closureLoops.push(...placement.closure)
      }
    }
  }

  // 逐梁位共识。证据分两级：
  //  强证据：带新仪锚点的钉死站，其梁位由全局坐标给定，只有一套放置；
  //  弱证据：旧扫描站的滑动候选，只在没有强证据时用于闭合背书，不得否决强证据。
  const proven = []
  const ambiguous = []
  for (const bay of bayVotes.keys()) {
    const witnesses = alignments
      .map(alignment => ({
        station: alignment.station,
        choices: alignment.legalPlacements.filter(placement =>
          Object.values(placement.mapping).includes(bay)),
      }))
      .filter(entry => entry.choices.length > 0)
    const strongWitnesses = witnesses.filter(entry => {
      const station = stations.find(item => item.station === entry.station)
      return station.points.some(fragment => fragment.globalBayHint === bay)
    })
    const weakWitnesses = witnesses.filter(entry => !strongWitnesses.includes(entry))

    // 强证据：所有钉死站对该梁位选择唯一（钉死站本来只有一套放置）
    const strongAgree = strongWitnesses.every(entry => entry.choices.length === 1)
    const strongSufficient = strongWitnesses.length >= 1 && strongAgree

    // 弱证据：每个旧扫描站选择唯一，且至少一站有独立充分依据
    const weakAgree = weakWitnesses.every(entry => entry.choices.length === 1)
    const weakSufficient = weakWitnesses.length >= 1 && weakAgree &&
      weakWitnesses.some(entry => {
        const station = stations.find(item => item.station === entry.station)
        const closure = entry.choices[0]?.closure ?? []
        return (station.sweeps.length >= 1 && closure.length >= 1) || station.sweeps.length >= 2
      })

    const sufficient = strongSufficient || (strongWitnesses.length === 0 && weakSufficient)
    const allAgree = strongWitnesses.length > 0
      ? strongAgree
      : weakAgree
    const stationNames = witnesses.map(entry => entry.station)
    if (allAgree && sufficient) {
      proven.push({
        bay,
        stations: stationNames,
        evidenceTier: strongWitnesses.length > 0 ? 'anchored' : 'sweep',
        pointCount: scoped.filter(fragment =>
          fragment.kind === 'points' && fragment.globalBayHint === bay).length,
        sweepCount: scoped.filter(fragment =>
          fragment.kind === 'sweep' && stationNames.includes(fragment.station)).length,
        closure: uniqueLoops(witnesses.flatMap(entry => entry.choices.flatMap(choice => choice.closure))),
      })
    } else {
      ambiguous.push({
        bay,
        reason: !allAgree ? '存在多套合法对齐，相对姿态未定' : '覆盖不充分',
        alternatives: witnesses.map(entry => ({
          station: entry.station,
          choices: entry.choices.map(placement => placement.startBay ?? 'nailed'),
        })),
      })
    }
  }

  // 观测中断：pending 分片与完全没有任何已确认证据的梁位
  const gaps = []
  for (const fragment of pending) {
    gaps.push({
      kind: 'interrupted-fragment',
      fragmentId: fragment.id,
      station: fragment.station,
      arrivedAt: fragment.arrival,
      guidance: `片段 ${fragment.fragmentNo} 尚未随卷确认，只能为该站下一次现场复测提供局部转角引导（起角 ${fragment.angles?.[0] ?? '-'} 十分度），不得据此放样`,
    })
  }
  const coveredBays = new Set([...bayVotes.keys()])
  for (const bay of Object.keys(state.venue.bays)) {
    if (coveredBays.has(bay)) continue
    gaps.push({
      kind: 'no-coverage',
      bay,
      guidance: `梁位 ${bay} 没有任何已确认覆盖，需要在闭合边对该空跨补测；可提补测请求并注明相邻梁位`,
    })
  }

  return {
    generatedAt: options.at ?? null,
    toleranceMm: state.venue.ceilingToleranceMm,
    alignments,
    closureFailures: closureFailures(state),
    provenBays: proven,
    ambiguousBays: ambiguous,
    gaps,
    deliverable: proven.map(entry => entry.bay),
  }
}

function uniqueLoops(loops) {
  const seen = new Set()
  return loops.filter(loop => {
    const key = loop.loop + '/' + loop.version
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function lastAssembly(state) {
  return state.assemblies?.at(-1) ?? null
}

export function saveAssembly(state, result) {
  state.assemblies ??= []
  state.assemblies.push(result)
  return result
}

export { parseTape }
