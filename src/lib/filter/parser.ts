import type {
  BgpPacket,
  BgpPathAttribute,
  BgpOpenMessage,
  BgpPrefix,
  BgpUpdateMessage,
  AsPathAttribute,
  NextHopAttribute,
  MpReachNlriAttribute,
} from '../bgp/types'
import type { EvpnRoute } from '../bgp/evpn'
import { formatExtendedCommunity } from '../bgp/extended-communities'
import { compilePrefixQuery, contains, formatPrefix, parsePrefix } from '../net/prefix'
import { getMessages, type Locale } from '../../i18n/locale'
import { pauseAt, runInSlices, runToEnd, type Sliced } from '../sliced'
import { Ipv4PrefixIndex, ipv4PrefixAddress } from '../net/ipv4-index'

// =============================================================================
// Token Types
// =============================================================================

export type Token =
  | { type: 'field'; value: string }
  | { type: 'operator'; value: Operator }
  | { type: 'string'; value: string }
  | { type: 'number'; value: number }
  | { type: 'and' }
  | { type: 'or' }
  | { type: 'not' }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' }
  /**
   * Characters the language has no use for, kept as one token rather than
   * skipped. Skipping them made `type = X and !!!` read as a query that simply
   * ended after `and`, and the error then talked about the end of the input
   * instead of the `!!!` the reader had typed.
   */
  | { type: 'invalid'; value: string }
  | { type: 'eof' }

// Ordered comparisons only exist for integer fields — see NUMERIC_FIELDS.
export type OrderedOperator = '<' | '<=' | '>' | '>='
export type MatchOperator = '=' | '!=' | 'contains' | 'not contains'
export type Operator = MatchOperator | OrderedOperator

export function isOrderedOperator(operator: Operator): operator is OrderedOperator {
  return operator === '<' || operator === '<=' || operator === '>' || operator === '>='
}

// =============================================================================
// AST Types
// =============================================================================

export type Expression = AndExpression | OrExpression | NotExpression | Comparison

export interface AndExpression {
  type: 'and'
  left: Expression
  right: Expression
}

export interface OrExpression {
  type: 'or'
  left: Expression
  right: Expression
}

export interface NotExpression {
  type: 'not'
  expr: Expression
}

export interface Comparison {
  type: 'comparison'
  field: string
  operator: Operator
  value: FilterValue
}

export type FilterValue = string | number | number[] | string[]

// =============================================================================
// Filter Fields Configuration
// =============================================================================

export const FILTER_FIELDS = {
  // Packet-level fields (SQL: packets table)
  type: {
    description: 'Message type',
    values: ['OPEN', 'UPDATE', 'NOTIFICATION', 'KEEPALIVE', 'ROUTE_REFRESH'],
    valueType: 'string' as const,
  },
  src_ip: {
    description: 'Source IP (packets.src_ip)',
    values: [] as string[],
    valueType: 'string' as const,
  },
  dst_ip: {
    description: 'Destination IP (packets.dst_ip)',
    values: [] as string[],
    valueType: 'string' as const,
  },
  src_port: {
    description: 'TCP source port — one side of a session; both: src_port = 179 or dst_port = 179',
    values: [] as string[],
    valueType: 'number' as const,
  },
  dst_port: {
    description: 'TCP destination port — pairs with src_port to separate colliding sessions',
    values: [] as string[],
    valueType: 'number' as const,
  },
  frame: {
    description: 'Frame number (the # column) — ranges with < <= > >=, e.g. frame >= 100',
    values: [] as string[],
    valueType: 'number' as const,
  },

  // Message-level fields (SQL: messages table)
  router_id: {
    description: 'Router ID (messages.router_id)',
    values: [] as string[],
    valueType: 'string' as const,
  },
  src_as: {
    description: 'Source AS (from OPEN message)',
    values: [] as string[],
    valueType: 'number' as const,
  },
  asn: {
    description: 'AS in AS_PATH (as_path.asn)',
    values: [] as string[],
    valueType: 'number' as const,
  },

  // Path attributes (SQL: path_attributes table)
  origin: {
    description: 'Origin (path_attributes.origin_value)',
    values: ['IGP', 'EGP', 'INCOMPLETE'],
    valueType: 'string' as const,
  },
  med: {
    description: 'MULTI_EXIT_DISC — ranges with < <= > >=, e.g. med > 100. Absent on an UPDATE that carries none',
    values: [] as string[],
    valueType: 'number' as const,
  },
  local_pref: {
    description: 'LOCAL_PREF — ranges with < <= > >=, e.g. local_pref >= 200. iBGP only; eBGP UPDATEs carry none',
    values: [] as string[],
    valueType: 'number' as const,
  },
  next_hop: {
    description: 'Next Hop (path_attributes.next_hop)',
    values: [] as string[],
    valueType: 'string' as const,
  },

  // Prefixes (SQL: nlri, withdrawn tables)
  prefix: {
    description: 'Prefix announced or withdrawn — the whole history of a route',
    values: [] as string[],
    valueType: 'string' as const,
  },
  nlri: {
    description: 'Announced prefix only (nlri.prefix)',
    values: [] as string[],
    valueType: 'string' as const,
  },
  withdrawn: {
    description: 'Withdrawn prefix only (withdrawn.prefix)',
    values: [] as string[],
    valueType: 'string' as const,
  },

  // Communities (SQL: communities table)
  community: {
    description: 'Community (communities.formatted)',
    values: [] as string[],
    valueType: 'string' as const,
  },

  // Extended communities (SQL: extended_communities table)
  rt: {
    description: 'Route Target, e.g. rt = 65001:100 — what decides which VRF a route lands in',
    values: [] as string[],
    valueType: 'string' as const,
  },
  ext_community: {
    description: 'Extended community as displayed, e.g. ext_community contains "MAC Mobility"',
    values: [] as string[],
    valueType: 'string' as const,
  },

  // EVPN routes (SQL: nlri, withdrawn tables)
  mac: {
    description: 'MAC in an EVPN route — follows one host, announced or withdrawn',
    values: [] as string[],
    valueType: 'string' as const,
  },
  vni: {
    description: 'VNI carried by an EVPN route — narrows a capture to one bridge domain',
    values: [] as string[],
    valueType: 'number' as const,
  },
  rd: {
    description: 'Route Distinguisher of an EVPN route, e.g. rd = 10.0.0.1:100',
    values: [] as string[],
    valueType: 'string' as const,
  },
  evpn_type: {
    description: 'EVPN route type: 1 A-D, 2 MAC/IP, 3 IMET, 4 Ethernet Segment, 5 IP Prefix',
    values: [] as string[],
    valueType: 'number' as const,
  },

  // Capabilities (SQL: capabilities table)
  capability: {
    description: 'Capability (capabilities.name)',
    values: [] as string[],
    valueType: 'string' as const,
  },
} as const

// Aliases for backwards compatibility (old name -> canonical name)
export const FIELD_ALIASES: Record<string, string> = {
  src: 'src_ip',
  dst: 'dst_ip',
  'router-id': 'router_id',
  my_as: 'src_as', // backwards compat
  as: 'src_as',
  aspath: 'asn',
  nexthop: 'next_hop',
  'large-community': 'community', // Same handling as community
  'route-target': 'rt',
  route_target: 'rt',
  'ext-community': 'ext_community',
  extcommunity: 'ext_community',
  'evpn-type': 'evpn_type',
  evpn: 'evpn_type',
}

export type FilterFieldName = keyof typeof FILTER_FIELDS

/**
 * Fields that name an address on either side of a packet: `ip = 10.0.13.1` is
 * `(src_ip = 10.0.13.1 or dst_ip = 10.0.13.1)`, which is how one follows a
 * peer in both directions without writing the pair out.
 *
 * They are rewritten into src_ip/dst_ip comparisons while parsing, so neither
 * evaluator — in memory or SQL — has a case of its own for them, and the two
 * cannot come to disagree about what they mean.
 */
export const BIDIRECTIONAL_FIELDS: Record<string, string> = {
  ip: 'Either address — src_ip or dst_ip, e.g. ip = 10.0.13.1',
  peer: 'Alias for ip: both directions of one peer',
}

export function isBidirectionalField(field: string): boolean {
  return field in BIDIRECTIONAL_FIELDS
}

// All valid field names (canonical + aliases)
const FIELD_NAMES = [
  ...Object.keys(FILTER_FIELDS),
  ...Object.keys(FIELD_ALIASES),
  ...Object.keys(BIDIRECTIONAL_FIELDS),
]

// Normalize field name (resolve alias to canonical name)
export function normalizeFieldName(field: string): string {
  return FIELD_ALIASES[field] || field
}

// Fields whose values are plain integers. Only these accept < <= > >=; ordering
// text would have to invent a collation that neither evaluator could agree on.
const NUMERIC_FIELDS = new Set(
  Object.entries(FILTER_FIELDS)
    .filter(([, def]) => def.valueType === 'number')
    .map(([name]) => name)
)

export function isNumericField(field: string): boolean {
  return NUMERIC_FIELDS.has(normalizeFieldName(field))
}

// =============================================================================
// Tokenizer
// =============================================================================

export class Tokenizer {
  private input: string
  private pos: number = 0
  private tokens: Token[] = []

  constructor(input: string) {
    this.input = input
  }

  tokenize(): Token[] {
    while (this.pos < this.input.length) {
      this.skipWhitespace()
      if (this.pos >= this.input.length) break

      const char = this.input[this.pos]

      if (char === '(') {
        this.tokens.push({ type: 'lparen' })
        this.pos++
      } else if (char === ')') {
        this.tokens.push({ type: 'rparen' })
        this.pos++
      } else if (char === ',') {
        this.tokens.push({ type: 'comma' })
        this.pos++
      } else if (char === '=' || (char === '!' && this.peek(1) === '=')) {
        if (char === '!') {
          this.tokens.push({ type: 'operator', value: '!=' })
          this.pos += 2
        } else {
          // `==` is what anyone coming from Wireshark types; it means `=`.
          this.tokens.push({ type: 'operator', value: '=' })
          this.pos += this.peek(1) === '=' ? 2 : 1
        }
      } else if (char === '<' || char === '>') {
        const operator = (this.peek(1) === '=' ? `${char}=` : char) as Operator
        this.tokens.push({ type: 'operator', value: operator })
        this.pos += operator.length
      } else if (char === '"' || char === "'") {
        this.tokens.push({ type: 'string', value: this.readQuoted() })
      } else if (this.isDigit(char)) {
        // Could be a number, IP address, or prefix (e.g., 192.168.1.1 or 10.0.0.0/8)
        const value = this.readNumberOrIp()
        if (typeof value === 'number') {
          this.tokens.push({ type: 'number', value })
        } else {
          this.tokens.push({ type: 'string', value })
        }
      } else if (this.isWordChar(char)) {
        this.readWord()
      } else {
        // A run of characters with no meaning here, reported where it stands.
        let text = ''
        while (
          this.pos < this.input.length &&
          !/\s/.test(this.input[this.pos]) &&
          !this.startsToken(this.input[this.pos])
        ) {
          text += this.input[this.pos]
          this.pos++
        }
        this.tokens.push({ type: 'invalid', value: text })
      }
    }

    this.tokens.push({ type: 'eof' })
    return this.tokens
  }

  /** Whether `char` begins a token the language knows, which ends an invalid run. */
  private startsToken(char: string): boolean {
    return (
      '(),=<>"\''.includes(char) ||
      (char === '!' && this.peek(1) === '=') ||
      this.isDigit(char) ||
      this.isWordChar(char)
    )
  }

  private skipWhitespace(): void {
    while (this.pos < this.input.length && /\s/.test(this.input[this.pos])) {
      this.pos++
    }
  }

  private peek(offset: number = 0): string {
    return this.input[this.pos + offset] || ''
  }

  private isDigit(char: string): boolean {
    return /[0-9]/.test(char)
  }

  private isWordChar(char: string): boolean {
    return /[\w\-.:/]/.test(char)
  }

  private readQuoted(): string {
    const quote = this.input[this.pos]
    this.pos++ // skip opening quote
    let value = ''
    while (this.pos < this.input.length && this.input[this.pos] !== quote) {
      if (this.input[this.pos] === '\\' && this.pos + 1 < this.input.length) {
        this.pos++
        value += this.input[this.pos]
      } else {
        value += this.input[this.pos]
      }
      this.pos++
    }
    this.pos++ // skip closing quote
    return value
  }

  private readNumberOrIp(): number | string {
    let str = ''
    let hasDot = false
    let hasSlash = false
    let hasColon = false

    // Read digits, dots, colons (IPv6), and slashes (prefix notation)
    while (this.pos < this.input.length) {
      const char = this.input[this.pos]
      if (this.isDigit(char)) {
        str += char
        this.pos++
      } else if (char === '.') {
        hasDot = true
        str += char
        this.pos++
      } else if (char === '/') {
        hasSlash = true
        str += char
        this.pos++
      } else if (char === ':') {
        hasColon = true
        str += char
        this.pos++
      } else if (hasColon && /[a-fA-F]/.test(char)) {
        // IPv6 hex digits
        str += char
        this.pos++
      } else {
        break
      }
    }

    // If it contains dots, colons, or slashes, treat as string (IP address or prefix)
    if (hasDot || hasSlash || hasColon) {
      return str
    }

    // Pure number
    return parseInt(str, 10)
  }

  private readWord(): void {
    let word = ''
    while (this.pos < this.input.length && this.isWordChar(this.input[this.pos])) {
      word += this.input[this.pos]
      this.pos++
    }

    const lower = word.toLowerCase()

    if (lower === 'and') {
      this.tokens.push({ type: 'and' })
    } else if (lower === 'or') {
      this.tokens.push({ type: 'or' })
    } else if (lower === 'not') {
      // Check if followed by 'contains'
      this.skipWhitespace()
      const savedPos = this.pos
      let nextWord = ''
      while (this.pos < this.input.length && this.isWordChar(this.input[this.pos])) {
        nextWord += this.input[this.pos]
        this.pos++
      }
      if (nextWord.toLowerCase() === 'contains') {
        this.tokens.push({ type: 'operator', value: 'not contains' })
      } else {
        // Revert and push 'not' as logical operator
        this.pos = savedPos
        this.tokens.push({ type: 'not' })
      }
    } else if (lower === 'contains') {
      this.tokens.push({ type: 'operator', value: 'contains' })
    } else if (FIELD_NAMES.includes(lower)) {
      this.tokens.push({ type: 'field', value: lower })
    } else {
      // Treat as string value
      this.tokens.push({ type: 'string', value: word })
    }
  }
}

// =============================================================================
// Recursive Descent Parser
// =============================================================================

/**
 * What went wrong, as data, so the interface can say it in the reader's
 * language. `message` is the same thing in English, for logs and tests.
 *
 * `got` is the offending text as typed, or null where the query simply ended.
 */
export type ParseErrorDetail =
  | { code: 'unexpected-token'; got: string | null }
  | { code: 'expected-field'; got: string | null }
  | { code: 'expected-operator'; field: string; got: string | null }
  | { code: 'expected-value'; field: string; operator: string }
  | { code: 'ordered-not-numeric'; field: string; operator: string; numericFields: string[] }
  | { code: 'expected-number'; field: string; operator: string }

export interface ParseError {
  message: string
  position: number
  detail: ParseErrorDetail
}

/** The English wording of a parse error. */
export function describeParseError(detail: ParseErrorDetail): string {
  const got = (text: string | null) => (text === null ? 'end of input' : `"${text}"`)
  switch (detail.code) {
    case 'unexpected-token':
      return `Unexpected ${got(detail.got)}`
    case 'expected-field':
      return detail.got === null
        ? 'The filter ends where a field name was expected'
        : `Expected a field name, got ${got(detail.got)}`
    case 'expected-operator':
      return `Expected an operator after "${detail.field}", got ${got(detail.got)}`
    case 'expected-value':
      return `Expected a value after "${detail.field} ${detail.operator}"`
    case 'ordered-not-numeric':
      return `Operator "${detail.operator}" is only valid for numeric fields (${detail.numericFields.join(', ')}), got "${detail.field}"`
    case 'expected-number':
      return `Expected a number after "${detail.field} ${detail.operator}"`
  }
}

export class Parser {
  private tokens: Token[]
  private pos: number = 0
  private errors: ParseError[] = []

  constructor(tokens: Token[]) {
    this.tokens = tokens
  }

  parse(): Expression | null {
    if (this.current().type === 'eof') {
      return null
    }
    const expr = this.parseOr()

    // Check for unconsumed tokens (except eof)
    if (this.current().type !== 'eof') {
      this.addError({ code: 'unexpected-token', got: this.tokenToString(this.current()) })
    }

    return expr
  }

  getErrors(): ParseError[] {
    return this.errors
  }

  private addError(detail: ParseErrorDetail): void {
    this.errors.push({ message: describeParseError(detail), position: this.pos, detail })
  }

  /** The token as the reader typed it; null for the end of the input. */
  private tokenToString(token: Token): string | null {
    switch (token.type) {
      case 'field':
      case 'string':
      case 'invalid':
        return token.value
      case 'number':
        return String(token.value)
      case 'operator':
        return token.value
      case 'and':
        return 'and'
      case 'or':
        return 'or'
      case 'not':
        return 'not'
      case 'lparen':
        return '('
      case 'rparen':
        return ')'
      case 'comma':
        return ','
      case 'eof':
        return null
    }
  }

  private current(): Token {
    return this.tokens[this.pos] || { type: 'eof' }
  }

  private advance(): Token {
    const token = this.current()
    this.pos++
    return token
  }

  private parseOr(): Expression {
    let left = this.parseAnd()

    while (this.current().type === 'or') {
      this.advance() // consume 'or'
      const right = this.parseAnd()
      left = { type: 'or', left, right }
    }

    return left
  }

  private parseAnd(): Expression {
    let left = this.parseUnary()

    while (this.current().type === 'and') {
      this.advance() // consume 'and'
      const right = this.parseUnary()
      left = { type: 'and', left, right }
    }

    return left
  }

  private parseUnary(): Expression {
    if (this.current().type === 'not') {
      this.advance() // consume 'not'
      const expr = this.parseUnary()
      return { type: 'not', expr }
    }

    return this.parsePrimary()
  }

  private parsePrimary(): Expression {
    // Handle parentheses
    if (this.current().type === 'lparen') {
      this.advance() // consume '('
      const expr = this.parseOr()
      if (this.current().type === 'rparen') {
        this.advance() // consume ')'
      }
      return expr
    }

    const bare = this.parseBareValue()
    if (bare) return bare

    // Handle comparison: field operator value
    return this.parseComparison()
  }

  /**
   * A value typed on its own, with no field: `10.0.13.1`, `10.0.0.0/8`,
   * `AS65001`. Read as the question it most likely is — traffic to or from
   * that address, routes in that block, paths through that AS — and rewritten
   * into the ordinary comparison, so it means exactly what the spelled-out
   * form does.
   */
  private parseBareValue(): Expression | null {
    const token = this.current()
    const next = this.tokens[this.pos + 1]
    if (token.type !== 'string' || next?.type === 'operator') return null

    const text = token.value
    const as = text.match(/^as(\d+)$/i)
    let expression: Expression | null = null
    if (as) {
      expression = { type: 'comparison', field: 'asn', operator: '=', value: Number(as[1]) }
    } else if (/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(text)) {
      expression = { type: 'comparison', field: 'mac', operator: '=', value: text }
    } else if ((FILTER_FIELDS.type.values as readonly string[]).includes(text.toUpperCase())) {
      expression = { type: 'comparison', field: 'type', operator: '=', value: text.toUpperCase() }
    } else if (parsePrefix(text)) {
      expression = text.includes('/')
        ? { type: 'comparison', field: 'prefix', operator: '=', value: text }
        : bidirectional(text, '=')
    }
    if (!expression) return null
    this.advance()
    return expression
  }

  private parseComparison(): Expression {
    const fieldToken = this.advance()
    if (fieldToken.type !== 'field') {
      this.addError({ code: 'expected-field', got: this.tokenToString(fieldToken) })
      return { type: 'comparison', field: '', operator: '=', value: '' }
    }

    const field = fieldToken.value

    const opToken = this.advance()
    if (opToken.type !== 'operator') {
      this.addError({ code: 'expected-operator', field, got: this.tokenToString(opToken) })
      return { type: 'comparison', field, operator: '=', value: '' }
    }

    const operator = opToken.value

    const value = this.parseValue()

    if (value === '') {
      this.addError({ code: 'expected-value', field, operator })
    } else if (isOrderedOperator(operator)) {
      // Both evaluators can only order integers, so the combination is rejected
      // here rather than silently matching nothing.
      if (!isNumericField(field)) {
        this.addError({ code: 'ordered-not-numeric', field, operator, numericFields: [...NUMERIC_FIELDS] })
      } else if (typeof coerceNumericValue(value) !== 'number') {
        this.addError({ code: 'expected-number', field, operator })
      }
    }

    if (isBidirectionalField(field)) {
      if (isOrderedOperator(operator)) return { type: 'comparison', field: 'src_ip', operator: '=', value: '' }
      return bidirectional(value, operator)
    }

    return { type: 'comparison', field, operator, value }
  }

  private parseValue(): FilterValue {
    const values: (string | number)[] = []

    // Read first value
    const firstValue = this.parseSingleValue()
    if (firstValue !== null) {
      values.push(firstValue)
    }

    // Check for comma-separated values
    while (this.current().type === 'comma') {
      this.advance() // consume ','
      const nextValue = this.parseSingleValue()
      if (nextValue !== null) {
        values.push(nextValue)
      }
    }

    if (values.length === 0) {
      return ''
    }

    if (values.length === 1) {
      return values[0]
    }

    // Multiple values - return as array
    if (typeof values[0] === 'number') {
      return values as number[]
    }
    return values as string[]
  }

  private parseSingleValue(): string | number | null {
    const token = this.current()
    if (token.type === 'string') {
      this.advance()
      return token.value
    }
    if (token.type === 'number') {
      this.advance()
      return token.value
    }
    return null
  }
}

/**
 * `ip <op> X` as src_ip/dst_ip comparisons. A positive match is either side
 * (`or`); a negative one is neither side (`and`) — `ip != X` excludes every
 * packet X took part in, not just the ones where it happened to be the source.
 */
function bidirectional(value: FilterValue, operator: MatchOperator): Expression {
  const src: Comparison = { type: 'comparison', field: 'src_ip', operator, value }
  const dst: Comparison = { type: 'comparison', field: 'dst_ip', operator, value }
  const negative = operator === '!=' || operator === 'not contains'
  return negative ? { type: 'and', left: src, right: dst } : { type: 'or', left: src, right: dst }
}

// =============================================================================
// Expression Evaluator
// =============================================================================

export function evaluate(expr: Expression | null, packet: BgpPacket): boolean {
  if (expr === null) return true
  return compiled(expr)(packet)
}

type PacketTest = (packet: BgpPacket) => boolean

/**
 * Each expression as a function of the packet, made once per expression.
 *
 * The evaluator used to walk the tree for every packet, and every comparison
 * re-read its query on the way: field aliases resolved, the value lowercased
 * or turned into a number, an address query parsed into a prefix — and the
 * field's values gathered into fresh arrays (every route, every AS of the
 * path) just to be searched. On a capture of millions of packets that was
 * most of a filter's time, and none of it depends on the packet. Compiled,
 * the query is read once and each packet only pays for the search.
 *
 * Keyed by the expression object, which is the parsed query's for as long
 * as it is applied. The rules are the tree walker's, field by field;
 * tests/lib/filter holds them.
 */
const compiledExpressions = new WeakMap<Expression, PacketTest>()
function compiled(expr: Expression): PacketTest {
  let test = compiledExpressions.get(expr)
  if (!test) {
    test = compile(expr)
    compiledExpressions.set(expr, test)
  }
  return test
}

function compile(expr: Expression): PacketTest {
  switch (expr.type) {
    case 'and': {
      const left = compiled(expr.left)
      const right = compiled(expr.right)
      return (packet) => left(packet) && right(packet)
    }
    case 'or': {
      const left = compiled(expr.left)
      const right = compiled(expr.right)
      return (packet) => left(packet) || right(packet)
    }
    case 'not': {
      const inner = compiled(expr.expr)
      return (packet) => !inner(packet)
    }
    case 'comparison':
      return compileComparison(expr)
  }
}

function compileComparison(expr: Comparison): PacketTest {
  const { operator, value } = expr
  // Normalize field name to handle aliases
  const field = normalizeFieldName(expr.field)

  if (isOrderedOperator(operator)) {
    return compileOrderedComparison(field, operator, value)
  }

  // `!=` and `not contains` are the complement of `=` and `contains`, as in
  // Wireshark: `prefix != 10.0.0.0/8` is every packet that `prefix =
  // 10.0.0.0/8` is not, OPENs and KEEPALIVEs included. Asked field by field
  // instead, a negation matched any UPDATE with one route outside the block —
  // and only UPDATEs — so a filter and its negation together did not cover the
  // capture. The SQL backend that used to answer large captures already read
  // it this way, which made the answer depend on the capture's size.
  if (operator === '!=') {
    const match = compileMatch(field, '=', value)
    return (packet) => !match(packet)
  }
  if (operator === 'not contains') {
    const match = compileMatch(field, 'contains', value)
    return (packet) => !match(packet)
  }
  return compileMatch(field, operator, value)
}

type PositiveOperator = '=' | 'contains'
type StringTest = (text: string) => boolean
type NumberTest = (n: number) => boolean

/** `matchString` for one query: compares lowercased, exactly or by substring. */
function stringTest(operator: PositiveOperator, value: FilterValue): StringTest {
  const query = String(value).toLowerCase()
  return operator === '='
    ? (text) => text.toLowerCase() === query
    : (text) => text.toLowerCase().includes(query)
}

/**
 * `matchNumber` for one query: a number is compared as a number, for
 * `contains` too; anything else as text against the number's digits.
 */
function numberTest(operator: PositiveOperator, value: FilterValue): NumberTest {
  if (typeof value === 'number') return (n) => n === value
  const query = String(value)
  return operator === '='
    ? (n) => String(n) === query
    : (n) => String(n).includes(query)
}

/**
 * An address field, honouring CIDR on the right-hand side.
 *
 * `src_ip = 10.0.0.0/8` asks whether the address falls inside that block, which
 * is what the same expression means once it reaches DuckDB. A plain address is
 * still a plain string comparison. A capture has few addresses and each packet
 * repeats one of them, so each address's answer is remembered.
 */
function ipTest(operator: PositiveOperator, value: FilterValue): StringTest {
  const query = parsePrefix(String(value))
  if (!query?.hasMask) return stringTest(operator, value)
  const answers = new Map<string, boolean>()
  return (text) => {
    let inside = answers.get(text)
    if (inside === undefined) {
      const address = parsePrefix(text)
      inside = address !== null && contains(query, address)
      if (answers.size >= MAX_REMEMBERED) answers.clear()
      answers.set(text, inside)
    }
    return inside
  }
}

/**
 * Announced or withdrawn routes against a prefix search.
 *
 * Same question the route analysis screen asks: a query with a mask selects the
 * routes inside it, a bare address selects the routes that cover it. Text that
 * is not an address at all stays a substring search over `prefix/length`.
 */
function prefixTest(operator: PositiveOperator, value: FilterValue): (route: BgpPrefix) => boolean {
  const query = parsePrefix(String(value))
  if (query) return compilePrefixQuery(query)
  const text = stringTest(operator, value)
  return (route) => text(formatPrefix(route))
}

/** The first attribute of `type` in an UPDATE, as the decoder parsed it. */
function attributeOf<T extends NonNullable<BgpPathAttribute['parsed']>['type']>(
  msg: BgpUpdateMessage,
  type: T
): Extract<NonNullable<BgpPathAttribute['parsed']>, { type: T }> | null {
  for (const attr of msg.pathAttributes) {
    if (attr.parsed?.type === type) return attr.parsed as Extract<NonNullable<BgpPathAttribute['parsed']>, { type: T }>
  }
  return null
}

/** Whether any announced route of the UPDATE — NLRI, then MP_REACH_NLRI — passes. */
function someAnnounced(msg: BgpUpdateMessage, test: (route: BgpPrefix) => boolean): boolean {
  for (const route of msg.nlri) if (test(route)) return true
  const mp = attributeOf(msg, 'MP_REACH_NLRI')
  if (mp) for (const route of mp.nlri) if (test(route)) return true
  return false
}

/** Whether any withdrawn route of the UPDATE — withdrawn, then MP_UNREACH_NLRI — passes. */
function someWithdrawn(msg: BgpUpdateMessage, test: (route: BgpPrefix) => boolean): boolean {
  for (const route of msg.withdrawnRoutes) if (test(route)) return true
  const mp = attributeOf(msg, 'MP_UNREACH_NLRI')
  if (mp) for (const route of mp.withdrawnRoutes) if (test(route)) return true
  return false
}

/** Whether any UPDATE of the packet passes. */
function someUpdate(packet: BgpPacket, test: (msg: BgpUpdateMessage) => boolean): boolean {
  for (const msg of packet.messages) {
    if (msg.type === 'UPDATE' && test(msg as BgpUpdateMessage)) return true
  }
  return false
}

/** Whether any OPEN of the packet passes. */
function someOpen(packet: BgpPacket, test: (msg: BgpOpenMessage) => boolean): boolean {
  for (const msg of packet.messages) {
    if (msg.type === 'OPEN' && test(msg as BgpOpenMessage)) return true
  }
  return false
}

/**
 * Whether any EVPN route of the packet, announced or withdrawn, passes.
 *
 * A MAC move is a withdrawal from one leaf and an advertisement from another,
 * so a filter that only saw announcements would show half of it.
 */
function someEvpn(packet: BgpPacket, test: (route: EvpnRoute) => boolean): boolean {
  const onRoute = (prefix: BgpPrefix) => prefix.evpn !== undefined && test(prefix.evpn)
  return someUpdate(packet, (msg) => someAnnounced(msg, onRoute) || someWithdrawn(msg, onRoute))
}

/** Whether any AS of the path passes. */
function someAs(path: AsPathAttribute, test: NumberTest): boolean {
  for (const segment of path.segments) {
    for (const asn of segment.asNumbers) if (test(asn)) return true
  }
  return false
}

/** `matchNumberArray` for one query, over an UPDATE's AS_PATH. */
function asPathTest(operator: PositiveOperator, value: FilterValue): (msg: BgpUpdateMessage) => boolean {
  // A quoted numeric value ("65001") is equivalent to the bare number
  const query = coerceNumericValue(value)
  if (typeof query === 'number') {
    // For aspath, "=" with single value means the path contains this AS
    const isQuery: NumberTest = (asn) => asn === query
    return (msg) => {
      const path = attributeOf(msg, 'AS_PATH')
      return path !== null && someAs(path, isQuery)
    }
  }
  // Query is an array of numbers: `=` is the exact sequence, `contains` a run in it
  if (Array.isArray(query) && query.every((v) => typeof v === 'number')) {
    const nums = query as number[]
    return (msg) => {
      const asPath = getAsPath(msg)
      return operator === '=' ? arraysEqual(asPath, nums) : containsSubsequence(asPath, nums)
    }
  }
  return () => false
}

/** A `=` or `contains` comparison; the negated operators are its complement. */
function compileMatch(field: string, operator: PositiveOperator, value: FilterValue): PacketTest {
  switch (field) {
    case 'type': {
      // Match if any message matches the type
      const test = stringTest(operator, value)
      return (packet) => packet.messages.some((msg) => test(msg.type))
    }

    case 'src_ip': {
      const test = ipTest(operator, value)
      return (packet) => test(packet.srcIp)
    }

    case 'dst_ip': {
      const test = ipTest(operator, value)
      return (packet) => test(packet.dstIp)
    }

    case 'src_port': {
      const test = numberTest(operator, value)
      return (packet) => test(packet.srcPort)
    }

    case 'dst_port': {
      const test = numberTest(operator, value)
      return (packet) => test(packet.dstPort)
    }

    case 'frame': {
      const test = numberTest(operator, value)
      return (packet) => test(packet.frameIndex)
    }

    case 'router_id': {
      const test = stringTest(operator, value)
      return (packet) => someOpen(packet, (msg) => test(msg.bgpIdentifier))
    }

    case 'capability': {
      const test = stringTest(operator, value)
      return (packet) => someOpen(packet, (msg) => msg.capabilities.some((c) => test(c.name)))
    }

    case 'src_as': {
      const test = numberTest(operator, value)
      return (packet) => someOpen(packet, (msg) => test(msg.fourByteAs ?? msg.myAs))
    }

    case 'asn': {
      const test = asPathTest(operator, value)
      return (packet) => someUpdate(packet, test)
    }

    case 'origin': {
      const test = stringTest(operator, value)
      return (packet) =>
        someUpdate(packet, (msg) => {
          const origin = attributeOf(msg, 'ORIGIN')?.value
          return !!origin && test(origin)
        })
    }

    case 'med': {
      const test = numberTest(operator, value)
      return (packet) =>
        someUpdate(packet, (msg) => {
          const med = attributeOf(msg, 'MULTI_EXIT_DISC')
          return med !== null && test(med.value)
        })
    }

    case 'local_pref': {
      const test = numberTest(operator, value)
      return (packet) =>
        someUpdate(packet, (msg) => {
          const localPref = attributeOf(msg, 'LOCAL_PREF')
          return localPref !== null && test(localPref.value)
        })
    }

    case 'next_hop': {
      const test = stringTest(operator, value)
      return (packet) =>
        someUpdate(packet, (msg) => {
          const nexthop = getNextHop(msg)
          return !!nexthop && test(nexthop)
        })
    }

    case 'community': {
      // Handle both standard and large communities
      const test = stringTest(operator, value)
      return (packet) =>
        someUpdate(packet, (msg) => {
          const communities = attributeOf(msg, 'COMMUNITIES')
          if (communities && communities.communities.some(test)) return true
          const large = attributeOf(msg, 'LARGE_COMMUNITIES')
          return (
            large !== null &&
            large.communities.some((c) => test(`${c.globalAdmin}:${c.localData1}:${c.localData2}`))
          )
        })
    }

    case 'rt': {
      const test = stringTest(operator, value)
      return (packet) =>
        someUpdate(packet, (msg) => {
          const ext = attributeOf(msg, 'EXTENDED_COMMUNITIES')
          return ext !== null && ext.communities.some((c) => c.kind === 'Route Target' && test(c.value))
        })
    }

    case 'ext_community': {
      const test = stringTest(operator, value)
      return (packet) =>
        someUpdate(packet, (msg) => {
          const ext = attributeOf(msg, 'EXTENDED_COMMUNITIES')
          return ext !== null && ext.communities.some((c) => test(formatExtendedCommunity(c)))
        })
    }

    // The EVPN fields look at announced and withdrawn routes alike: following a
    // MAC through a move means seeing the withdrawal as much as the new route.
    case 'mac': {
      const test = stringTest(operator, value)
      return (packet) => someEvpn(packet, (route) => !!route.macAddress && test(route.macAddress))
    }

    case 'rd': {
      const test = stringTest(operator, value)
      return (packet) => someEvpn(packet, (route) => test(route.rd))
    }

    case 'vni': {
      const test = numberTest(operator, value)
      return (packet) =>
        someEvpn(
          packet,
          (route) =>
            (route.label !== undefined && test(route.label)) || (route.label2 !== undefined && test(route.label2))
        )
    }

    case 'evpn_type': {
      const test = numberTest(operator, value)
      return (packet) => someEvpn(packet, (route) => test(route.routeType))
    }

    case 'prefix': {
      // Match both announced (NLRI) and withdrawn prefixes
      const test = prefixTest(operator, value)
      return (packet) => someUpdate(packet, (msg) => someAnnounced(msg, test) || someWithdrawn(msg, test))
    }

    case 'nlri': {
      const test = prefixTest(operator, value)
      return (packet) => someUpdate(packet, (msg) => someAnnounced(msg, test))
    }

    case 'withdrawn': {
      const test = prefixTest(operator, value)
      return (packet) => someUpdate(packet, (msg) => someWithdrawn(msg, test))
    }

    default:
      return () => false
  }
}

/**
 * Compiles `<`, `<=`, `>`, `>=`, which only apply to the integer fields.
 *
 * Kept apart from the equality path so the field-by-field matchers keep their
 * equality shape.
 */
function compileOrderedComparison(field: string, operator: OrderedOperator, value: FilterValue): PacketTest {
  const query = coerceNumericValue(value)
  if (typeof query !== 'number') return () => false
  const test: NumberTest = (n) => compareOrdered(n, operator, query)

  switch (field) {
    case 'src_port':
      return (packet) => test(packet.srcPort)

    case 'dst_port':
      return (packet) => test(packet.dstPort)

    case 'frame':
      return (packet) => test(packet.frameIndex)

    case 'src_as':
      return (packet) => someOpen(packet, (msg) => test(msg.fourByteAs ?? msg.myAs))

    case 'asn':
      // Any AS in the path satisfying the comparison selects the packet, the
      // same question the EXISTS subquery asks in SQL.
      return (packet) =>
        someUpdate(packet, (msg) => {
          const path = attributeOf(msg, 'AS_PATH')
          return path !== null && someAs(path, test)
        })

    // Absent is not zero and not a match: an UPDATE with no MED must not be
    // swept in by `med < 100`, which would otherwise select most of an eBGP
    // capture.
    case 'med':
      return (packet) =>
        someUpdate(packet, (msg) => {
          const med = attributeOf(msg, 'MULTI_EXIT_DISC')
          return med !== null && test(med.value)
        })

    case 'local_pref':
      return (packet) =>
        someUpdate(packet, (msg) => {
          const localPref = attributeOf(msg, 'LOCAL_PREF')
          return localPref !== null && test(localPref.value)
        })

    case 'vni':
      return (packet) =>
        someEvpn(
          packet,
          (route) =>
            (route.label !== undefined && test(route.label)) || (route.label2 !== undefined && test(route.label2))
        )

    case 'evpn_type':
      return (packet) => someEvpn(packet, (route) => test(route.routeType))

    default:
      return () => false
  }
}

function compareOrdered(fieldValue: number, operator: OrderedOperator, query: number): boolean {
  switch (operator) {
    case '<':
      return fieldValue < query
    case '<=':
      return fieldValue <= query
    case '>':
      return fieldValue > query
    case '>=':
      return fieldValue >= query
  }
}

// =============================================================================
// Helper functions for extracting BGP attributes
// =============================================================================

function getAsPath(msg: BgpUpdateMessage): number[] {
  const path = attributeOf(msg, 'AS_PATH')
  if (!path) return []
  if (path.segments.length === 1) return path.segments[0].asNumbers
  const out: number[] = []
  for (const seg of path.segments) {
    for (const asn of seg.asNumbers) out.push(asn)
  }
  return out
}

function getNextHop(msg: BgpUpdateMessage): string | null {
  // Check NEXT_HOP attribute first, then MP_REACH_NLRI for IPv6
  let mpNextHop: string | null = null
  for (const attr of msg.pathAttributes) {
    const parsed = attr.parsed
    if (!parsed) continue
    if (parsed.type === 'NEXT_HOP') return (parsed as NextHopAttribute).address
    if (parsed.type === 'MP_REACH_NLRI' && mpNextHop === null) {
      mpNextHop = (parsed as MpReachNlriAttribute).nextHop
    }
  }
  return mpNextHop
}

/**
 * Numeric fields accept quoted values, e.g. `asn = "65001"` from the value dropdown.
 * Convert those to real numbers so numeric matching applies; leave anything else as is.
 */
function coerceNumericValue(value: FilterValue): FilterValue {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim())
  }
  if (Array.isArray(value)) {
    const coerced = value.map((v) =>
      typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v
    )
    if (coerced.every((v) => typeof v === 'number')) return coerced as number[]
  }
  return value
}

function arraysEqual(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function containsSubsequence(arr: number[], sub: number[]): boolean {
  if (sub.length === 0) return true
  if (sub.length > arr.length) return false

  for (let i = 0; i <= arr.length - sub.length; i++) {
    let match = true
    for (let j = 0; j < sub.length; j++) {
      if (arr[i + j] !== sub[j]) {
        match = false
        break
      }
    }
    if (match) return true
  }
  return false
}

// =============================================================================
// Public API (backwards compatible)
// =============================================================================

export interface ParsedQuery {
  expression: Expression | null
  errors: ParseError[]
}

export function parseQuery(query: string): ParsedQuery {
  const tokenizer = new Tokenizer(query)
  const tokens = tokenizer.tokenize()
  const parser = new Parser(tokens)
  const expression = parser.parse()
  const errors = parser.getErrors()
  return { expression, errors }
}

export function matchPacket(packet: BgpPacket, query: ParsedQuery): boolean {
  return evaluate(query.expression, packet)
}

/**
 * The packets matching `query`, as a loop that pauses now and then (see
 * `lib/sliced.ts`), so a large capture can be filtered in slices that leave
 * typing and scrolling responsive between them.
 */
export function* filterPacketsWork(packets: BgpPacket[], query: ParsedQuery): Sliced<BgpPacket[]> {
  if (query.expression === null) return packets.slice()
  const match = compiled(query.expression)
  const matched: BgpPacket[] = []
  for (let index = 0; index < packets.length; index++) {
    if (pauseAt(index)) yield
    const packet = packets[index]
    if (match(packet)) matched.push(packet)
  }
  return matched
}

/**
 * The transport-level view of a frame, which is all a non-BGP frame (a SYN, a
 * bare ACK, an RST) has to be filtered on.
 */
export interface TransportFrame {
  frameIndex: number
  srcIp: string
  dstIp: string
  srcPort?: number
  dstPort?: number
}

/**
 * Evaluates a filter against a frame that carries no BGP.
 *
 * The frame is presented to the ordinary evaluator as a packet with no
 * messages, so the address, port and frame fields behave exactly as they do on
 * BGP packets, and every BGP-only condition (`type`, `prefix`, `asn`, ...)
 * simply finds nothing to match — the same answer it gives for a KEEPALIVE.
 * That is what lets the All Packets view narrow a session down to its
 * handshake and teardown without inventing separate semantics for them.
 *
 * A frame with no ports (ICMP, a fragment) is given NaN, which equals nothing.
 */
export function matchTransportFrame(frame: TransportFrame, query: ParsedQuery): boolean {
  const shim = {
    frameIndex: frame.frameIndex,
    srcIp: frame.srcIp,
    dstIp: frame.dstIp,
    srcPort: frame.srcPort ?? Number.NaN,
    dstPort: frame.dstPort ?? Number.NaN,
    messages: [],
  } as unknown as BgpPacket
  return evaluate(query.expression, shim)
}

// Legacy tokenize function for autocomplete
export function tokenize(query: string): Token[] {
  const tokenizer = new Tokenizer(query)
  return tokenizer.tokenize()
}

// =============================================================================
// Autocomplete
// =============================================================================

export interface Suggestion {
  text: string
  description: string
  insertText: string
}

export function getSuggestions(
  query: string,
  cursorPosition: number,
  packets: BgpPacket[],
  locale: Locale = 'en',
  options: {
    /**
     * Offer no values until `filterValuesForAsync` has gathered them, rather
     * than gathering them here and now. For callers that keep typing
     * responsive on a large capture; see `dynamicValuesFor`.
     */
    onlyGatheredValues?: boolean
  } = {}
): Suggestion[] {
  const s = getMessages(locale).filterSuggestions
  const beforeCursor = query.slice(0, cursorPosition)
  const tokens = tokenize(beforeCursor).filter((t) => t.type !== 'eof')
  const lastToken = tokens[tokens.length - 1]
  const secondLastToken = tokens[tokens.length - 2]
  const thirdLastToken = tokens[tokens.length - 3]

  const endsWithSpace = beforeCursor.length > 0 && /\s$/.test(beforeCursor)
  // Only the value branches below need the capture's values, so they are
  // fetched there: focusing an empty box, or typing a field name, reads none.
  const valuesOf = (field: FilterFieldName): string[] => {
    if (options.onlyGatheredValues && !hasStaticValues(field) && !dynamicValuesCache.has(packets)) return []
    return getFieldValues(field, () => dynamicValuesFor(packets))
  }

  // After complete expression - suggest logical operators
  if (
    endsWithSpace &&
    (lastToken?.type === 'string' || lastToken?.type === 'number') &&
    secondLastToken?.type === 'operator'
  ) {
    return [
      { text: 'and', description: s.andDesc, insertText: 'and ' },
      { text: 'or', description: s.orDesc, insertText: 'or ' },
    ]
  }

  // After operator with space - suggest values
  if (endsWithSpace && lastToken?.type === 'operator' && secondLastToken?.type === 'field') {
    const field = normalizeFieldName(secondLastToken.value) as FilterFieldName
    const values = valuesOf(field)

    return values.slice(0, 15).map((v) => ({
      text: v,
      description: field,
      insertText: v.includes(' ') ? `"${v}"` : v,
    }))
  }

  // After operator (no space yet) - suggest values
  if (lastToken?.type === 'operator' && secondLastToken?.type === 'field') {
    const field = normalizeFieldName(secondLastToken.value) as FilterFieldName
    const values = valuesOf(field)

    return values.slice(0, 15).map((v) => ({
      text: v,
      description: field,
      insertText: v.includes(' ') ? `"${v}"` : v,
    }))
  }

  // Typing value after operator - filter values
  if (
    (lastToken?.type === 'string' || lastToken?.type === 'number') &&
    secondLastToken?.type === 'operator' &&
    thirdLastToken?.type === 'field'
  ) {
    const field = normalizeFieldName(thirdLastToken.value) as FilterFieldName
    const values = valuesOf(field)
    const currentValue = String(lastToken.type === 'string' ? lastToken.value : lastToken.value).toLowerCase()

    const filtered: Suggestion[] = []
    for (let i = 0; i < values.length; i++) {
      const v = values[i]
      if (v.toLowerCase().includes(currentValue)) {
        filtered.push({
          text: v,
          description: field,
          insertText: v.includes(' ') ? `"${v}"` : v,
        })
        if (filtered.length >= 15) break
      }
    }
    return filtered
  }

  // After field - suggest operators
  if (lastToken?.type === 'field') {
    const suggestions: Suggestion[] = [
      { text: '=', description: s.opEq, insertText: '=' },
      { text: '!=', description: s.opNeq, insertText: '!=' },
    ]
    if (isNumericField(lastToken.value)) {
      suggestions.push(
        { text: '<', description: s.opLt, insertText: '<' },
        { text: '<=', description: s.opLte, insertText: '<=' },
        { text: '>', description: s.opGt, insertText: '>' },
        { text: '>=', description: s.opGte, insertText: '>=' }
      )
    }
    suggestions.push({ text: 'contains', description: s.opContains, insertText: 'contains ' })
    return suggestions
  }

  // After logical operator with space - suggest fields
  if (endsWithSpace && (lastToken?.type === 'and' || lastToken?.type === 'or')) {
    return getFieldSuggestions('', locale)
  }

  // After logical operator (no space) - suggest fields
  if (lastToken?.type === 'and' || lastToken?.type === 'or') {
    return getFieldSuggestions('', locale)
  }

  // Typing something - filter fields
  if (lastToken?.type === 'string') {
    const currentWord = lastToken.value.toLowerCase()
    return getFieldSuggestions(currentWord, locale)
  }

  // Empty or start - show all fields
  return getFieldSuggestions('', locale)
}

/**
 * True when the suggestion list has nothing left to offer: a single entry that
 * is exactly what was typed before the cursor. Showing it anyway leaves a
 * one-line dropdown over whatever sits under the filter box — the packet
 * count, the type badges — until the reader dismisses it.
 */
export function suggestionsAreSettled(beforeCursor: string, suggestions: Suggestion[]): boolean {
  if (suggestions.length !== 1) return false
  const typed = beforeCursor.match(/[^\s()=!<>,]*$/)?.[0] ?? ''
  if (!typed) return false
  const unquote = (text: string) => text.replace(/^["']|["']$/g, '')
  const normalize = (text: string) => unquote(text).toLowerCase()
  return (
    normalize(typed) === normalize(suggestions[0].text) ||
    normalize(typed) === normalize(suggestions[0].insertText.trim())
  )
}

// Get field suggestions, including common examples
function getFieldSuggestions(filter: string, locale: Locale = 'en'): Suggestion[] {
  const s = getMessages(locale).filterSuggestions
  const suggestions: Suggestion[] = []

  // Add canonical field names with examples
  for (const [key, info] of Object.entries(FILTER_FIELDS)) {
    if (!filter || key.toLowerCase().includes(filter)) {
      const examples = info.values.length > 0
        ? info.values.slice(0, 3).join(', ')
        : ''
      suggestions.push({
        text: key,
        description: examples || s.fields[key] || info.description,
        insertText: key,
      })
    }
  }

  const bidirectionalDescriptions: Record<string, string> =
    locale === 'ja'
      ? {
          ip: '送受信どちらかの IP（src_ip または dst_ip。例: ip = 10.0.13.1）',
          peer: 'ip の別名（1 ピアの双方向）',
        }
      : BIDIRECTIONAL_FIELDS

  for (const [field, desc] of Object.entries(bidirectionalDescriptions)) {
    if (!filter || field.includes(filter)) {
      suggestions.push({ text: field, description: desc, insertText: field })
    }
  }

  // Add common aliases
  const aliasDescriptions: Record<string, string> =
    locale === 'ja'
      ? {
          src: '送信元 IP（src_ip の別名）',
          dst: '宛先 IP（dst_ip の別名）',
          as: '送信元 AS（src_as の別名）',
          aspath: 'AS_PATH 内の AS（asn の別名）',
          nexthop: 'Next Hop（next_hop の別名）',
        }
      : {
          src: 'Source IP (alias for src_ip)',
          dst: 'Destination IP (alias for dst_ip)',
          as: 'Source AS (alias for src_as)',
          aspath: 'AS in path (alias for asn)',
          nexthop: 'Next hop (alias for next_hop)',
        }

  for (const [alias, desc] of Object.entries(aliasDescriptions)) {
    if (!filter || alias.toLowerCase().includes(filter)) {
      suggestions.push({
        text: alias,
        description: desc,
        insertText: alias,
      })
    }
  }

  return suggestions
}

/**
 * The values each field takes in these packets, worked out once per packet
 * array.
 *
 * Suggestions are recomputed on every keystroke — twice, once to decide
 * whether to open the list and once to render it — and gathering the values
 * walks every route of every packet. On a 50MB capture that was four seconds
 * per character, the freeze that typing a filter suffered most. The values do
 * not depend on what is typed, only on the packets, and a capture's (or a
 * session's) packets are one array for as long as they are shown.
 *
 * Even once, on a large capture it is seconds — three at 200MB, the longest
 * freeze left after a load, paid on the first focus of the filter box. So the
 * box gathers them in slices (`filterValuesForAsync`) and leaves the value
 * suggestions out until they are in (`getSuggestions`' `onlyGatheredValues`).
 */
const dynamicValuesCache = new WeakMap<BgpPacket[], DynamicValues>()
function dynamicValuesFor(packets: BgpPacket[]): DynamicValues {
  let values = dynamicValuesCache.get(packets)
  if (!values) {
    values = { sets: runToEnd(extractDynamicValues(packets)), sorted: new Map() }
    dynamicValuesCache.set(packets, values)
  }
  return values
}

/** Whether the field values for these packets are already gathered. */
export function hasFilterValues(packets: BgpPacket[]): boolean {
  return dynamicValuesCache.has(packets)
}

/**
 * Gather the field values for these packets in slices that hand the page back
 * between them, into the same cache `getSuggestions` reads. Resolves to false
 * if `signal` aborts first.
 */
export async function filterValuesForAsync(packets: BgpPacket[], signal?: AbortSignal): Promise<boolean> {
  if (dynamicValuesCache.has(packets)) return true
  const sets = await runInSlices(extractDynamicValues(packets), signal)
  if (!sets) return false
  // Gathered synchronously in the meantime, by a suggestion that could not
  // wait: keep that one.
  if (!dynamicValuesCache.has(packets)) dynamicValuesCache.set(packets, { sets, sorted: new Map() })
  return true
}

/** A field's values as sets, plus each field's sorted list once it is asked for. */
interface DynamicValues {
  sets: Record<string, Set<string>>
  sorted: Map<FilterFieldName, string[]>
}

/**
 * How many already-read attribute lists and prefixes to remember before
 * starting over; see `extractDynamicValues`. Forgetting only means reading one
 * again, never a value missed.
 */
const MAX_REMEMBERED = 1 << 16

function* extractDynamicValues(packets: BgpPacket[]): Sliced<Record<string, Set<string>>> {
  // Use canonical field names
  const values: Record<string, Set<string>> = {
    src_ip: new Set(),
    dst_ip: new Set(),
    router_id: new Set(),
    capability: new Set(),
    src_as: new Set(),
    asn: new Set(),
    origin: new Set(),
    next_hop: new Set(),
    community: new Set(),
    rt: new Set(),
    ext_community: new Set(),
    mac: new Set(),
    vni: new Set(),
    rd: new Set(),
    evpn_type: new Set(),
    prefix: new Set(),
    nlri: new Set(),
    withdrawn: new Set(),
  }

  // The decoder hands every UPDATE that repeats an earlier one's attributes
  // the same attribute list, and every repeat of a prefix the same prefix
  // object (see `shared-decode.ts`). What a list or a prefix contributes is
  // the same each time, so each is read once: on a capture that repeats
  // itself, most of the work this used to do.
  const readAttributes = new Set<BgpPathAttribute[]>()
  const readAnnounced = new Set<BgpPrefix>()
  const readWithdrawn = new Set<BgpPrefix>()
  const firstTime = <T>(seen: Set<T>, value: T): boolean => {
    if (seen.has(value)) return false
    if (seen.size >= MAX_REMEMBERED) seen.clear()
    seen.add(value)
    return true
  }
  // IPv4 prefixes, nearly all of them, are recognised by address instead:
  // remembered without limit and without building their text, which on a
  // table transfer of a million routes the sets above could not hold — each
  // repeat was formatted and added again.
  const listedAnnounced = new Ipv4PrefixIndex()
  const listedWithdrawn = new Ipv4PrefixIndex()
  const firstListing = (listed: Ipv4PrefixIndex, seen: Set<BgpPrefix>, prefix: BgpPrefix): boolean => {
    const address = ipv4PrefixAddress(prefix)
    if (address < 0) return firstTime(seen, prefix)
    if (listed.get(address | 0, prefix.length) >= 0) return false
    listed.add(address | 0, prefix.length, 0)
    return true
  }
  const addEvpn = (prefix: BgpPrefix) => {
    const route = prefix.evpn
    if (!route) return
    if (route.macAddress) values.mac.add(route.macAddress)
    if (route.rd) values.rd.add(route.rd)
    if (route.label !== undefined) values.vni.add(String(route.label))
    values.evpn_type.add(String(route.routeType))
  }

  const addAnnounced = (p: BgpPrefix) => {
    if (!firstListing(listedAnnounced, readAnnounced, p)) return
    const text = formatPrefix(p)
    values.prefix.add(text)
    values.nlri.add(text)
    addEvpn(p)
  }
  const addWithdrawn = (p: BgpPrefix) => {
    if (!firstListing(listedWithdrawn, readWithdrawn, p)) return
    const text = formatPrefix(p)
    values.prefix.add(text)
    values.withdrawn.add(text)
    addEvpn(p)
  }
  const seenAsns = new Set<number>()

  for (let index = 0; index < packets.length; index++) {
    if (pauseAt(index)) yield
    const packet = packets[index]
    values.src_ip.add(packet.srcIp)
    values.dst_ip.add(packet.dstIp)

    for (const msg of packet.messages) {
      if (msg.type === 'OPEN') {
        const openMsg = msg as BgpOpenMessage
        values.router_id.add(openMsg.bgpIdentifier)
        values.src_as.add(String(openMsg.fourByteAs ?? openMsg.myAs))
        for (const cap of openMsg.capabilities) {
          values.capability.add(cap.name)
        }
      }

      if (msg.type === 'UPDATE') {
        const updateMsg = msg as BgpUpdateMessage
        if (firstTime(readAttributes, updateMsg.pathAttributes)) {
          let nextHop: string | null = null
          let mpNextHop: string | null = null
          for (const attr of updateMsg.pathAttributes) {
            const parsed = attr.parsed
            if (!parsed) continue
            switch (parsed.type) {
              case 'AS_PATH':
                for (const seg of parsed.segments) {
                  for (const asNum of seg.asNumbers) {
                    if (!seenAsns.has(asNum)) {
                      seenAsns.add(asNum)
                      values.asn.add(String(asNum))
                    }
                  }
                }
                break
              case 'ORIGIN':
                if (parsed.value) values.origin.add(parsed.value)
                break
              case 'NEXT_HOP':
                if (nextHop === null) nextHop = parsed.address
                break
              case 'COMMUNITIES':
                for (const c of parsed.communities) values.community.add(c)
                break
              case 'LARGE_COMMUNITIES':
                for (const c of parsed.communities) {
                  values.community.add(`${c.globalAdmin}:${c.localData1}:${c.localData2}`)
                }
                break
              case 'EXTENDED_COMMUNITIES':
                for (const c of parsed.communities) {
                  values.ext_community.add(formatExtendedCommunity(c))
                  if (c.kind === 'Route Target') values.rt.add(c.value)
                }
                break
              case 'MP_REACH_NLRI':
                if (mpNextHop === null && parsed.nextHop) mpNextHop = parsed.nextHop
                for (const p of parsed.nlri) addAnnounced(p)
                break
              case 'MP_UNREACH_NLRI':
                for (const p of parsed.withdrawnRoutes) addWithdrawn(p)
                break
            }
          }
          const nh = nextHop ?? mpNextHop
          if (nh) values.next_hop.add(nh)
        }
        // Announced and withdrawn are remembered apart: a prefix seen
        // announced still has to land among the withdrawn when it goes.
        for (const p of updateMsg.nlri) addAnnounced(p)
        for (const p of updateMsg.withdrawnRoutes) addWithdrawn(p)
      }
    }
  }

  return values
}

/** Whether a field's suggestions are a fixed list, needing nothing from the capture. */
function hasStaticValues(field: FilterFieldName): boolean {
  return !isBidirectionalField(field) && (!FILTER_FIELDS[field] || FILTER_FIELDS[field].values.length > 0)
}

/**
 * Sorted distinct values for a filter field in `packets`, backed by the same
 * cache as `getSuggestions` and `filterValuesForAsync`.
 */
export function getFilterFieldValues(packets: BgpPacket[], field: FilterFieldName): string[] {
  return getFieldValues(field, () => dynamicValuesFor(packets))
}

const NUMERIC_VALUE_FIELDS = new Set<string>(['asn', 'src_as'])
const IP_VALUE_FIELDS = new Set<string>([
  'ip',
  'peer',
  'src_ip',
  'dst_ip',
  'next_hop',
  'prefix',
  'nlri',
  'withdrawn',
])

function compareNumericStrings(a: string, b: string): number {
  return Number(a) - Number(b)
}

function compareIpFirst(a: string, b: string): number {
  const aIsV6 = a.includes(':')
  const bIsV6 = b.includes(':')
  if (aIsV6 !== bIsV6) return aIsV6 ? 1 : -1
  return a < b ? -1 : a > b ? 1 : 0
}

/** `dynamicValuesOf` is only called for a field whose values come from the capture. */
function getFieldValues(field: FilterFieldName, dynamicValuesOf: () => DynamicValues): string[] {
  const fieldDef = FILTER_FIELDS[field]
  if (!isBidirectionalField(field)) {
    if (!fieldDef) return []
    if (fieldDef.values.length > 0) return fieldDef.values as unknown as string[]
  }
  const dynamicValues = dynamicValuesOf()

  // Sorted once per field: a prefix field can hold hundreds of thousands of
  // values, and sorting them was a per-keystroke cost of its own.
  let sorted = dynamicValues.sorted.get(field)
  if (!sorted) {
    const { sets } = dynamicValues
    const list = isBidirectionalField(field)
      ? Array.from(new Set([...(sets.src_ip ?? []), ...(sets.dst_ip ?? [])]))
      : Array.from(sets[field] ?? [])
    if (NUMERIC_VALUE_FIELDS.has(field)) list.sort(compareNumericStrings)
    else if (IP_VALUE_FIELDS.has(field)) list.sort(compareIpFirst)
    else list.sort()
    sorted = list
    dynamicValues.sorted.set(field, sorted)
  }
  return sorted
}
