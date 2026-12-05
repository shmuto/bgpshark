import { describe, test, expect } from 'bun:test'
import * as arrow from 'apache-arrow'
import {
  BoolColumn,
  DictionaryColumn,
  DictionaryKeys,
  Int32Column,
  NumberColumn,
  StringDictionaryColumn,
  TimestampColumn,
  TextColumn,
  TextListColumn,
  batchToIpc,
  tableBatch,
  type Column,
  type TableBatch,
} from '../../../src/lib/db/arrow-columns'

/**
 * The loader writes each value straight into the buffers of an Arrow batch,
 * so what DuckDB receives is only as right as these buffers. Each test writes
 * a batch, serialises it the way the loader does, reads it back with Arrow's
 * own reader, and compares row by row.
 */
function roundTrip(batch: TableBatch<Record<string, Column>>) {
  return arrow.tableFromIPC(batchToIpc(arrow, batch)).toArray().map((row) => row.toJSON())
}

function makeBatch() {
  return tableBatch('t', () => ({
    n: new NumberColumn(),
    b: new BoolColumn(),
    s: new TextColumn(),
    l: new TextListColumn(),
  }))
}

describe('arrow columns', () => {
  test('a reset batch reuses its buffers without carrying anything over', () => {
    // The loader resets each table's batch after sending it and writes the
    // next chunk into the same buffers, so nothing of the first chunk — a
    // value, a set bit, a dictionary entry — may show through in the second.
    const batch = tableBatch('t', () => {
      const keys = new DictionaryKeys<string>()
      return {
        n: new NumberColumn(),
        i: new Int32Column(),
        b: new BoolColumn(),
        s: new TextColumn(),
        d: new StringDictionaryColumn(),
        k: new DictionaryColumn(keys),
        l: new TextListColumn(),
        t: new TimestampColumn(),
      }
    })
    const write = (count: number, tag: string) => {
      const c = batch.columns
      for (let r = 0; r < count; r++) {
        const row = batch.rows++
        // The first chunk fills the odd rows, the second the even ones, so a
        // validity bit left set would show as a value where the second wrote none.
        if (r % 2 === (tag === 'first' ? 0 : 1)) continue
        c.n.set(row, r + 0.5)
        c.i.set(row, r)
        c.b.set(row, tag === 'first')
        c.s.set(row, `${tag}${r}`)
        c.d.set(row, `${tag}${r % 3}`)
        const entry = c.k.keys.set(row, `${tag}-${r % 2}`)
        if (entry >= 0) c.k.add(entry, `${tag}-key`)
        c.l.set(row, [tag, String(r)])
        c.t.set(row, 1_700_000_000_000 + r)
      }
    }
    write(3000, 'first')
    roundTrip(batch)
    batch.reset()
    write(5, 'second')
    const rows = roundTrip(batch).map((r) => ({ ...r, l: r.l ? [...r.l] : r.l, t: r.t === null ? null : Number(r.t) }))
    const expected = (r: number) =>
      r % 2 === 1
        ? { n: null, i: null, b: null, s: null, d: null, k: null, l: null, t: null }
        : {
            n: r + 0.5,
            i: r,
            b: false,
            s: `second${r}`,
            d: `second${r % 3}`,
            k: 'second-key',
            l: ['second', String(r)],
            t: 1_700_000_000_000 + r,
          }
    expect(rows).toEqual([0, 1, 2, 3, 4].map(expected))
  })

  test('values come back as written, with NULL for whatever a row left out', () => {
    const batch = makeBatch()
    const c = batch.columns
    let row = batch.rows++
    c.n.set(row, 42)
    c.b.set(row, true)
    c.s.set(row, '10.0.0.0/8')
    c.l.set(row, ['one', 'two'])
    row = batch.rows++
    // Nothing written: every column is NULL here.
    row = batch.rows++
    c.n.set(row, 0)
    c.b.set(row, false)
    c.s.set(row, '')
    c.l.set(row, [])

    const rows = roundTrip(batch)
    expect(rows.map((r) => ({ ...r, l: r.l ? [...r.l] : r.l }))).toEqual([
      { n: 42, b: true, s: '10.0.0.0/8', l: ['one', 'two'] },
      { n: null, b: null, s: null, l: null },
      { n: 0, b: false, s: '', l: [] },
    ])
  })

  test('non-finite numbers are NULL, as the loader has always written them', () => {
    const batch = makeBatch()
    for (const value of [NaN, Infinity, -Infinity, 7]) batch.columns.n.set(batch.rows++, value)
    expect(roundTrip(batch).map((r) => r.n)).toEqual([null, null, null, 7])
  })

  test('text that is not ASCII is encoded as UTF-8', () => {
    const batch = makeBatch()
    for (const value of ['plain', 'キープアライブ', 'naïve', 'a😀b']) batch.columns.s.set(batch.rows++, value)
    expect(roundTrip(batch).map((r) => r.s)).toEqual(['plain', 'キープアライブ', 'naïve', 'a😀b'])
  })

  test('columns grow past their first allocation', () => {
    const batch = makeBatch()
    const count = 5000
    for (let i = 0; i < count; i++) {
      const row = batch.rows++
      batch.columns.n.set(row, i)
      batch.columns.b.set(row, i % 3 === 0)
      if (i % 7 !== 0) batch.columns.s.set(row, `prefix-${i}`)
      batch.columns.l.set(row, i % 5 === 0 ? [`w${i}`] : [])
    }
    const rows = roundTrip(batch)
    expect(rows.length).toBe(count)
    for (const i of [0, 1, 6, 7, 1023, 1024, 4095, 4999]) {
      expect(rows[i].n).toBe(i)
      expect(rows[i].b).toBe(i % 3 === 0)
      expect(rows[i].s).toBe(i % 7 !== 0 ? `prefix-${i}` : null)
      expect([...rows[i].l]).toEqual(i % 5 === 0 ? [`w${i}`] : [])
    }
  })

  test('a reset batch starts empty and leaves the sent buffers alone', () => {
    const batch = makeBatch()
    batch.columns.s.set(batch.rows++, 'first')
    const sent = batchToIpc(arrow, batch)
    batch.reset()
    expect(batch.rows).toBe(0)
    batch.columns.s.set(batch.rows++, 'second')
    expect(arrow.tableFromIPC(sent).toArray().map((r) => r.toJSON().s)).toEqual(['first'])
    expect(roundTrip(batch).map((r) => r.s)).toEqual(['second'])
  })

  test('Int32 columns refuse a value that would wrap', () => {
    const column = new Int32Column()
    column.set(0, 2_147_483_647)
    column.set(1, -5)
    column.set(2, null)
    expect(() => column.set(3, 4_294_967_295)).toThrow(RangeError)
    expect(() => column.set(3, 1.5)).toThrow(RangeError)
    const batch = tableBatch('t', () => ({ i: column }))
    batch.rows = 3
    expect(roundTrip(batch).map((r) => r.i)).toEqual([2_147_483_647, -5, null])
  })

  test('timestamps keep the millisecond, past 2038 and before 1970 alike', () => {
    const times = [Date.UTC(2026, 0, 1, 0, 0, 0, 123), Date.UTC(2100, 5, 1), Date.UTC(1969, 11, 31, 23, 59, 59, 999), 0]
    const batch = tableBatch('t', () => ({ ts: new TimestampColumn() }))
    for (const ms of times) batch.columns.ts.set(batch.rows++, ms)
    batch.columns.ts.set(batch.rows++, Number.NaN)
    const read = arrow.tableFromIPC(batchToIpc(arrow, batch)).getChild('ts')!.toArray()
    expect(Array.from(read, (v) => (v === null ? null : Number(v)))).toEqual([...times, 0])
    expect(roundTrip(batch).map((r) => r.ts)[4]).toBeNull()
  })

  test('dictionary columns read back as the text each row was given', () => {
    const batch = tableBatch('t', () => ({ s: new StringDictionaryColumn() }))
    const values = ['10.0.0.1', '10.0.0.2', '10.0.0.1', null, 'é', '10.0.0.2']
    for (const value of values) batch.columns.s.set(batch.rows++, value)
    expect(roundTrip(batch).map((r) => r.s)).toEqual(values)
  })

  test('columns sharing keys work their values out once per key, and keep a NULL value NULL', () => {
    type Route = { prefix: string; bits: string | null }
    const a: Route = { prefix: '10.0.0.0', bits: '4:00001010' }
    const evpn: Route = { prefix: '[2] 00:0c:29:aa:bb:cc', bits: null }
    let computed = 0
    const batch = tableBatch('t', () => {
      const keys = new DictionaryKeys<Route>()
      return { prefix: new DictionaryColumn(keys), bits: new DictionaryColumn(keys) }
    })
    for (const route of [a, evpn, a, a, evpn]) {
      const c = batch.columns
      const entry = c.prefix.keys.set(batch.rows++, route)
      if (entry >= 0) {
        computed++
        c.prefix.add(entry, route.prefix)
        c.bits.add(entry, route.bits)
      }
    }
    expect(computed).toBe(2)
    expect(roundTrip(batch)).toEqual([
      { prefix: a.prefix, bits: a.bits },
      { prefix: evpn.prefix, bits: null },
      { prefix: a.prefix, bits: a.bits },
      { prefix: a.prefix, bits: a.bits },
      { prefix: evpn.prefix, bits: null },
    ])
  })

  test('several dictionary columns in one batch keep their own values', () => {
    const batch = tableBatch('t', () => ({ x: new StringDictionaryColumn(), y: new StringDictionaryColumn() }))
    batch.columns.x.set(batch.rows, 'a')
    batch.columns.y.set(batch.rows++, 'b')
    batch.columns.x.set(batch.rows, 'c')
    batch.columns.y.set(batch.rows++, 'b')
    expect(roundTrip(batch)).toEqual([
      { x: 'a', y: 'b' },
      { x: 'c', y: 'b' },
    ])
  })

  test('all-NULL columns emit arrow.Null() and transition cleanly to populated batches after reset', () => {
    const batch = tableBatch('t', () => ({
      n: new NumberColumn(),
      i: new Int32Column(),
      b: new BoolColumn(),
      s: new TextColumn(),
      d: new StringDictionaryColumn(),
      l: new TextListColumn(),
      t: new TimestampColumn(),
    }))

    // Batch 1: every column is all-NULL
    batch.rows = 3
    const ipc1 = batchToIpc(arrow, batch)
    const table1 = arrow.tableFromIPC(ipc1)
    for (const field of table1.schema.fields) {
      expect(arrow.DataType.isNull(field.type)).toBe(true)
    }
    expect(table1.toArray().map((r) => r.toJSON())).toEqual([
      { n: null, i: null, b: null, s: null, d: null, l: null, t: null },
      { n: null, i: null, b: null, s: null, d: null, l: null, t: null },
      { n: null, i: null, b: null, s: null, d: null, l: null, t: null },
    ])

    // Batch 2: after reset, every column has values
    batch.reset()
    const row = batch.rows++
    batch.columns.n.set(row, 1.5)
    batch.columns.i.set(row, 42)
    batch.columns.b.set(row, true)
    batch.columns.s.set(row, 'hello')
    batch.columns.d.set(row, '10.0.0.1')
    batch.columns.l.set(row, ['warn'])
    batch.columns.t.set(row, 1_700_000_000_000)
    const rows2 = roundTrip(batch).map((r) => ({ ...r, l: [...r.l], t: Number(r.t) }))
    expect(rows2).toEqual([
      { n: 1.5, i: 42, b: true, s: 'hello', d: '10.0.0.1', l: ['warn'], t: 1_700_000_000_000 },
    ])

    // Batch 3: back to all-NULL after reset
    batch.reset()
    batch.rows = 2
    const table3 = arrow.tableFromIPC(batchToIpc(arrow, batch))
    for (const field of table3.schema.fields) {
      expect(arrow.DataType.isNull(field.type)).toBe(true)
    }
    expect(table3.numRows).toBe(2)
  })
})
