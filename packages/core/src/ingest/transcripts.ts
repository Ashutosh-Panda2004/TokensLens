import { SchemaDriftError } from '../shared/errors.js';
import { logger } from '../shared/logger.js';
import { asArray, asFiniteNumber, asRecord, asString } from '../shared/guards.js';
import { hashIdentifier, toJournalRelativePath } from '../privacy/identifiers.js';
import { splitBufferIntoLines } from './reader.js';
import type { NormaliseResult } from './normalise.js';
import type { ToolCallInvocation, ToolCallRound, TurnRecord } from '../model/turn-record.js';

/**
 * Parser for the Copilot harness transcript store:
 * `workspaceStorage/<hash>/GitHub.copilot-chat/transcripts/<session>.jsonl`.
 *
 * Since VS Code 1.142 made the harness the default for new sessions, this
 * is where new sessions are written. The legacy `chatSessions` journal
 * simply stops growing, which is how a ledger can freeze mid-October
 * while real usage continues.
 *
 * Format: one JSON object per line, `{ type, data, id, timestamp,
 * parentId }`, with types `session.start`, `user.message`,
 * `assistant.turn_start`, `assistant.message`, `assistant.usage`,
 * `tool.execution_start`, `tool.execution_complete` and
 * `assistant.turn_end`. It is an undocumented internal format and the
 * exact usage fields vary by build, so extraction is deliberately
 * tolerant, in this order per turn:
 *
 *  1. Explicit usage numbers wherever they appear on the turn's events
 *     (`inputTokens`/`promptTokens`, `outputTokens`/`completionTokens`,
 *     `modelTotals`, `copilotCredits`, `totalNanoAiu`/`nanoAiu`).
 *  2. Otherwise tokens estimated from content length (chars / 4), with
 *     no credits figure, so the ledger prices the turn from the rate
 *     card and labels it modelled. Content itself is never stored, only
 *     its length, same rule as tool results in the journal parser.
 *
 * One turn (a user message and everything until the next one) becomes
 * one `TurnRecord`, matching the journal's one-request-one-record shape.
 * The request id is the turn's own id when the transcript carries one,
 * else a stable `<sessionId>#<turnIndex>` form, so re-ingesting the same
 * file replaces rather than duplicates, and a session present in both
 * stores dedupes on the shared request id where one exists.
 */

interface TurnAccumulator {
  index: number;
  ts?: number;
  offset: number;
  requestId?: string;
  model?: string;
  promptTokens?: number;
  outputTokens?: number;
  credits?: number;
  userChars: number;
  assistantChars: number;
  toolResultChars: number;
  rounds: ToolCallRound[];
  openRound?: { id: string; ts: number; toolCalls: ToolCallInvocation[] };
  sawAssistant: boolean;
}

function parseTimestamp(value: unknown): number | undefined {
  const numeric = asFiniteNumber(value);
  if (numeric !== undefined) return numeric;
  const text = asString(value);
  if (!text) return undefined;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function contentChars(value: unknown): number {
  const text = asString(value);
  if (text !== undefined) return text.length;
  const record = asRecord(value);
  if (record) {
    const inner = asString(record.text) ?? asString(record.value) ?? asString(record.content);
    if (inner !== undefined) return inner.length;
    return JSON.stringify(record).length;
  }
  const items = asArray(value);
  if (items) return items.reduce<number>((sum, item) => sum + contentChars(item), 0);
  return 0;
}

/** First finite number among the named fields, searched shallowly. */
function pickNumber(
  record: Record<string, unknown>,
  fields: readonly string[],
): number | undefined {
  for (const field of fields) {
    const value = asFiniteNumber(record[field]);
    if (value !== undefined) return value;
  }
  const usage = asRecord(record.usage);
  if (usage) {
    for (const field of fields) {
      const value = asFiniteNumber(usage[field]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function absorbUsage(turn: TurnAccumulator, data: Record<string, unknown>): void {
  const model = asString(data.model) ?? asString(data.modelId) ?? asString(data.resolvedModel);
  if (model) turn.model = model;

  const requestId = asString(data.requestId) ?? asString(data.apiCallId) ?? asString(data.turnId);
  if (requestId && !turn.requestId) turn.requestId = requestId;

  // Per-model totals summed over every call in the turn, when present.
  const totals = asRecord(data.modelTotals);
  if (totals) {
    let input = 0;
    let output = 0;
    let saw = false;
    for (const [modelName, raw] of Object.entries(totals)) {
      const entry = asRecord(raw);
      if (!entry) continue;
      saw = true;
      if (!turn.model) turn.model = modelName;
      input += asFiniteNumber(entry.inputTokens) ?? 0;
      output += asFiniteNumber(entry.outputTokens) ?? 0;
    }
    if (saw) {
      turn.promptTokens = (turn.promptTokens ?? 0) + input;
      turn.outputTokens = (turn.outputTokens ?? 0) + output;
    }
  }

  const prompt = pickNumber(data, ['inputTokens', 'promptTokens']);
  if (prompt !== undefined) turn.promptTokens = (turn.promptTokens ?? 0) + prompt;
  const output = pickNumber(data, ['outputTokens', 'completionTokens']);
  if (output !== undefined) turn.outputTokens = (turn.outputTokens ?? 0) + output;

  const credits = pickNumber(data, ['copilotCredits', 'credits']);
  if (credits !== undefined) {
    turn.credits = (turn.credits ?? 0) + credits;
  } else {
    const nanoAiu = pickNumber(data, ['totalNanoAiu', 'nanoAiu']);
    if (nanoAiu !== undefined) turn.credits = (turn.credits ?? 0) + nanoAiu / 1e9;
  }
}

function closeRound(turn: TurnAccumulator): void {
  if (!turn.openRound) return;
  turn.rounds.push({
    id: turn.openRound.id,
    ts: turn.openRound.ts,
    toolCalls: turn.openRound.toolCalls,
    retries: 0,
  });
  turn.openRound = undefined;
}

const CHARS_PER_TOKEN = 4;

function finishTurn(
  turn: TurnAccumulator,
  sessionId: string,
  hashedSessionId: string,
  sourceFile: string,
): TurnRecord | undefined {
  closeRound(turn);
  if (!turn.sawAssistant && turn.promptTokens === undefined && turn.credits === undefined) {
    return undefined; // a user message with no reply yet, incomplete, not drift
  }
  const promptTokens =
    turn.promptTokens ??
    Math.max(1, Math.round((turn.userChars + turn.toolResultChars) / CHARS_PER_TOKEN));
  const outputTokens =
    turn.outputTokens ?? Math.max(0, Math.round(turn.assistantChars / CHARS_PER_TOKEN));
  return {
    sessionId: hashedSessionId,
    requestId: turn.requestId ?? `${sessionId}#${String(turn.index)}`,
    ts: turn.ts ?? 0,
    model: turn.model ?? 'unknown',
    promptTokens,
    outputTokens,
    ...(turn.credits !== undefined ? { credits: turn.credits } : {}),
    costCentres: [],
    rounds: turn.rounds,
    edits: [],
    compactions: [],
    contentReferences: [],
    turnIndex: turn.index,
    source: { file: sourceFile, offset: turn.offset },
  };
}

/**
 * Parses one transcript buffer into normalised records. Malformed lines
 * and unrecognised event types are skipped and counted as drift, never
 * fatal to the rest of the file. Throws only when the file contains no
 * recognisable transcript events at all.
 */
export function normaliseTranscript(
  buffer: Buffer,
  sourceFile: string,
  salt: string,
): NormaliseResult {
  const relativeSourceFile = toJournalRelativePath(sourceFile);
  const lines = splitBufferIntoLines(buffer);

  let sessionId: string | undefined;
  let recognised = 0;
  const driftErrors: SchemaDriftError[] = [];
  const turns: TurnAccumulator[] = [];
  let current: TurnAccumulator | undefined;

  const startTurn = (offset: number, ts: number | undefined): TurnAccumulator => {
    const turn: TurnAccumulator = {
      index: turns.length,
      offset,
      userChars: 0,
      assistantChars: 0,
      toolResultChars: 0,
      rounds: [],
      sawAssistant: false,
      ...(ts !== undefined ? { ts } : {}),
    };
    turns.push(turn);
    return turn;
  };

  for (const line of lines) {
    let candidate: unknown;
    try {
      candidate = JSON.parse(line.text);
    } catch {
      driftErrors.push(
        new SchemaDriftError(
          `Malformed transcript line at byte ${String(line.offset)} in ${relativeSourceFile}.`,
          {
            field: 'line',
            expected: 'one JSON object per line',
            actual: line.text.slice(0, 80),
            sourceFile: relativeSourceFile,
          },
        ),
      );
      continue;
    }
    const event = asRecord(candidate);
    const type = event && asString(event.type);
    if (!event || !type) continue;
    const data = asRecord(event.data) ?? {};
    const ts = parseTimestamp(event.timestamp) ?? parseTimestamp(data.timestamp);

    switch (type) {
      case 'session.start': {
        recognised += 1;
        sessionId = asString(data.sessionId) ?? asString(event.sessionId) ?? sessionId;
        break;
      }
      case 'user.message': {
        recognised += 1;
        current = startTurn(line.offset, ts);
        current.userChars += contentChars(data.content ?? data.message ?? data.text);
        absorbUsage(current, data);
        break;
      }
      case 'assistant.turn_start': {
        recognised += 1;
        if (!current) current = startTurn(line.offset, ts);
        if (current.ts === undefined && ts !== undefined) current.ts = ts;
        absorbUsage(current, data);
        break;
      }
      case 'assistant.message': {
        recognised += 1;
        if (!current) current = startTurn(line.offset, ts);
        current.sawAssistant = true;
        current.assistantChars += contentChars(data.content ?? data.message ?? data.text);
        absorbUsage(current, data);
        break;
      }
      case 'assistant.usage': {
        recognised += 1;
        if (!current) current = startTurn(line.offset, ts);
        current.sawAssistant = true;
        absorbUsage(current, data);
        break;
      }
      case 'tool.execution_start': {
        recognised += 1;
        if (!current) current = startTurn(line.offset, ts);
        if (!current.openRound) {
          current.openRound = {
            id:
              asString(data.toolCallId) ??
              asString(event.id) ??
              `round-${String(current.rounds.length)}`,
            ts: ts ?? current.ts ?? 0,
            toolCalls: [],
          };
        }
        const callId = asString(data.toolCallId) ?? asString(data.id) ?? asString(event.id);
        const name = asString(data.toolName) ?? asString(data.name);
        if (callId && name) current.openRound.toolCalls.push({ id: callId, name });
        absorbUsage(current, data);
        break;
      }
      case 'tool.execution_complete': {
        recognised += 1;
        if (!current) current = startTurn(line.offset, ts);
        current.toolResultChars += contentChars(data.result ?? data.output ?? data.content);
        closeRound(current);
        absorbUsage(current, data);
        break;
      }
      case 'assistant.turn_end': {
        recognised += 1;
        if (!current) current = startTurn(line.offset, ts);
        current.sawAssistant = true;
        absorbUsage(current, data);
        current = undefined;
        break;
      }
      default:
        logger.debug(`Skipping unrecognised transcript event "${type}" in ${relativeSourceFile}`);
    }
  }

  if (recognised === 0) {
    throw new SchemaDriftError(
      `${relativeSourceFile} contains no recognisable transcript events.`,
      {
        field: 'type',
        expected: 'type-discriminated transcript events',
        actual: undefined,
        sourceFile: relativeSourceFile,
      },
    );
  }

  // The file name is the session id when session.start is absent.
  const fallbackId =
    relativeSourceFile
      .split('/')
      .pop()
      ?.replace(/\.jsonl$/, '') ?? 'unknown-session';
  const effectiveSessionId = sessionId ?? fallbackId;
  const hashedSessionId = hashIdentifier(effectiveSessionId, salt);

  const records: TurnRecord[] = [];
  for (const turn of turns) {
    const record = finishTurn(turn, effectiveSessionId, hashedSessionId, relativeSourceFile);
    if (record) records.push(record);
  }
  return { records, driftErrors };
}

/** True when a buffer looks like a harness transcript rather than a journal. */
export function looksLikeTranscript(buffer: Buffer): boolean {
  const firstLine = splitBufferIntoLines(buffer)[0];
  if (!firstLine) return false;
  try {
    const candidate: unknown = JSON.parse(firstLine.text);
    const record = asRecord(candidate);
    return record !== undefined && typeof record.type === 'string' && !('kind' in record);
  } catch {
    return false;
  }
}
