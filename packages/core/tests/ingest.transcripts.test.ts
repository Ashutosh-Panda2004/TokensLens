import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverChatSessionDirs, discoverGlobalChatSessionDirs } from '../src/ingest/discovery.js';
import { normaliseTranscript } from '../src/ingest/transcripts.js';
import { normaliseRequest } from '../src/ingest/normalise.js';
import { ingestAllDiscovered, ingestFile } from '../src/ingest/pipeline.js';
import { getIngestedFileState, openDatabase } from '../src/store/database.js';

const SALT = 'test-salt';
const SOURCE =
  '/home/dev/.config/Code/User/workspaceStorage/ws1/GitHub.copilot-chat/transcripts/sess-1.jsonl';

function transcript(lines: readonly unknown[]): Buffer {
  return Buffer.from(lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
}

const SESSION_START = {
  type: 'session.start',
  timestamp: '2026-12-01T10:00:00.000Z',
  data: { sessionId: 'sess-1', version: 1, producer: 'copilot-agent' },
};

describe('harness transcripts', () => {
  it('normalises a normal session with explicit usage and credits', () => {
    const { records, driftErrors } = normaliseTranscript(
      transcript([
        SESSION_START,
        {
          type: 'user.message',
          timestamp: '2026-12-01T10:00:01.000Z',
          data: { content: 'fix the bug' },
        },
        {
          type: 'assistant.turn_start',
          timestamp: '2026-12-01T10:00:02.000Z',
          data: { requestId: 'req-1', model: 'claude-sonnet-5' },
        },
        {
          type: 'assistant.message',
          timestamp: '2026-12-01T10:00:05.000Z',
          data: { content: 'done' },
        },
        {
          type: 'assistant.usage',
          timestamp: '2026-12-01T10:00:05.000Z',
          data: {
            model: 'claude-sonnet-5',
            inputTokens: 12000,
            outputTokens: 800,
            totalNanoAiu: 25_000_000_000,
          },
        },
        { type: 'assistant.turn_end', timestamp: '2026-12-01T10:00:06.000Z', data: {} },
      ]),
      SOURCE,
      SALT,
    );
    expect(driftErrors).toHaveLength(0);
    expect(records).toHaveLength(1);
    expect(records[0]?.requestId).toBe('req-1');
    expect(records[0]?.model).toBe('claude-sonnet-5');
    expect(records[0]?.promptTokens).toBe(12000);
    expect(records[0]?.outputTokens).toBe(800);
    expect(records[0]?.credits).toBe(25);
    expect(records[0]?.ts).toBe(Date.parse('2026-12-01T10:00:01.000Z'));
    expect(records[0]?.source.file).toBe('ws1/GitHub.copilot-chat/transcripts/sess-1.jsonl');
  });

  it('sums multi-round tool use into one turn record', () => {
    const { records } = normaliseTranscript(
      transcript([
        SESSION_START,
        { type: 'user.message', timestamp: 1764583201000, data: { content: 'run the tests' } },
        { type: 'assistant.turn_start', timestamp: 1764583202000, data: { model: 'gpt-6-luna' } },
        {
          type: 'tool.execution_start',
          timestamp: 1764583203000,
          data: { toolCallId: 'call-1', toolName: 'run_terminal' },
        },
        {
          type: 'tool.execution_complete',
          timestamp: 1764583204000,
          data: { toolCallId: 'call-1', result: 'x'.repeat(400) },
        },
        {
          type: 'tool.execution_start',
          timestamp: 1764583205000,
          data: { toolCallId: 'call-2', toolName: 'read_file' },
        },
        {
          type: 'tool.execution_complete',
          timestamp: 1764583206000,
          data: { toolCallId: 'call-2', result: 'y'.repeat(800) },
        },
        { type: 'assistant.message', timestamp: 1764583207000, data: { content: 'all green' } },
        {
          type: 'assistant.usage',
          timestamp: 1764583207000,
          data: { inputTokens: 5000, outputTokens: 300 },
        },
        {
          type: 'assistant.usage',
          timestamp: 1764583208000,
          data: { inputTokens: 7000, outputTokens: 200 },
        },
        { type: 'assistant.turn_end', timestamp: 1764583209000, data: {} },
      ]),
      SOURCE,
      SALT,
    );
    expect(records).toHaveLength(1);
    expect(records[0]?.promptTokens).toBe(12000);
    expect(records[0]?.outputTokens).toBe(500);
    expect(records[0]?.rounds).toHaveLength(2);
    expect(records[0]?.rounds[0]?.toolCalls[0]?.name).toBe('run_terminal');
    expect(records[0]?.credits).toBeUndefined();
  });

  it('estimates tokens from content length when no usage is recorded, credits absent for modelled pricing', () => {
    const { records } = normaliseTranscript(
      transcript([
        SESSION_START,
        { type: 'user.message', timestamp: 1764583201000, data: { content: 'a'.repeat(400) } },
        {
          type: 'assistant.message',
          timestamp: 1764583202000,
          data: { content: 'b'.repeat(800), model: 'claude-haiku-4-5' },
        },
        { type: 'assistant.turn_end', timestamp: 1764583203000, data: {} },
      ]),
      SOURCE,
      SALT,
    );
    expect(records).toHaveLength(1);
    expect(records[0]?.promptTokens).toBe(100);
    expect(records[0]?.outputTokens).toBe(200);
    expect(records[0]?.credits).toBeUndefined();
  });

  it('skips a malformed line and still ingests the good turns around it', () => {
    const good = transcript([
      SESSION_START,
      { type: 'user.message', timestamp: 1764583201000, data: { content: 'hi' } },
      {
        type: 'assistant.message',
        timestamp: 1764583202000,
        data: { content: 'hello', model: 'm' },
      },
      { type: 'assistant.turn_end', timestamp: 1764583203000, data: {} },
    ]).toString('utf8');
    const buffer = Buffer.from(good + '{"type":"assistant.message",broken\n', 'utf8');
    const { records, driftErrors } = normaliseTranscript(buffer, SOURCE, SALT);
    expect(records).toHaveLength(1);
    expect(driftErrors).toHaveLength(1);
  });
});

describe('journal whole-request totals fallback', () => {
  it('reads modelTotals and totalNanoAiu when metadata token fields are absent', () => {
    const record = normaliseRequest(
      {
        requestId: 'req-new-shape',
        timestamp: 1764583201000,
        modelTotals: {
          'claude-sonnet-5': { inputTokens: 9000, cachedTokens: 4000, outputTokens: 600 },
          'gpt-6-luna': { inputTokens: 1000, outputTokens: 100 },
        },
        totalNanoAiu: 12_500_000_000,
        result: { metadata: {} },
      },
      { index: 0, sessionId: 's', sourceFile: 'f', offset: 0, salt: SALT },
    );
    expect(record?.promptTokens).toBe(10000);
    expect(record?.outputTokens).toBe(700);
    expect(record?.credits).toBe(12.5);
    expect(record?.model).toBe('claude-sonnet-5');
  });
});

describe('discovery and pipeline over both stores', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tokenlens-transcripts-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeSession(root: string, workspaceId: string, relative: string, body: string) {
    const path = join(root, workspaceId, relative);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, body);
    return path;
  }

  it('discovers transcripts-only workspaces and global session dirs', async () => {
    const root = join(dir, 'User', 'workspaceStorage');
    await writeSession(root, 'ws-new', 'GitHub.copilot-chat/transcripts/sess-1.jsonl', '{}\n');
    await writeSession(root, 'ws-old', 'chatSessions/sess-2.jsonl', '{}\n');
    await mkdir(join(dir, 'User', 'globalStorage', 'emptyWindowChatSessions'), { recursive: true });
    await mkdir(join(dir, 'User', 'globalStorage', 'transferredChatSessions'), { recursive: true });

    const found = await discoverChatSessionDirs([root]);
    expect(found.map((w) => w.workspaceId).sort()).toEqual(['ws-new', 'ws-old']);
    expect(found.find((w) => w.workspaceId === 'ws-new')?.transcriptsDir).toContain('transcripts');
    expect(found.find((w) => w.workspaceId === 'ws-new')?.chatSessionsDir).toBeUndefined();

    const global = await discoverGlobalChatSessionDirs([root]);
    expect(global).toHaveLength(2);
  });

  it('ingests transcripts, dedupes against the chatSessions copy, and retries drifted files', async () => {
    const root = join(dir, 'User', 'workspaceStorage');
    const journal = [
      JSON.stringify({ kind: 0, v: { sessionId: 'sess-1', requests: [] } }),
      JSON.stringify({
        kind: 2,
        k: ['requests'],
        v: [
          {
            requestId: 'req-shared',
            timestamp: 1764583201000,
            modelId: 'claude-sonnet-5',
            copilotCredits: 25,
            result: {
              metadata: {
                promptTokens: 12000,
                outputTokens: 800,
                resolvedModel: 'claude-sonnet-5',
              },
            },
          },
        ],
      }),
    ].join('\n');
    await writeSession(root, 'ws1', 'chatSessions/sess-1.jsonl', journal + '\n');
    const transcriptBody = transcript([
      SESSION_START,
      { type: 'user.message', timestamp: 1764583201000, data: { content: 'fix the bug' } },
      {
        type: 'assistant.turn_start',
        timestamp: 1764583202000,
        data: { requestId: 'req-shared', model: 'claude-sonnet-5' },
      },
      { type: 'assistant.message', timestamp: 1764583205000, data: { content: 'done' } },
      {
        type: 'assistant.usage',
        timestamp: 1764583205000,
        data: { inputTokens: 12000, outputTokens: 800, copilotCredits: 25 },
      },
      { type: 'assistant.turn_end', timestamp: 1764583206000, data: {} },
    ]).toString('utf8');
    const transcriptPath = await writeSession(
      root,
      'ws1',
      'GitHub.copilot-chat/transcripts/sess-1.jsonl',
      transcriptBody,
    );

    const db = openDatabase(':memory:');
    const summary = await ingestAllDiscovered(db, dir, [root]);
    expect(summary.totalDriftErrors).toBe(0);
    const count = db.prepare('SELECT COUNT(*) AS n FROM request').get() as { n: number };
    expect(count.n).toBe(1); // same request id in both stores, counted once

    // A drifted file is not marked ingested, so the next run retries it.
    const badPath = join(dir, 'bad.jsonl');
    await writeFile(badPath, '{"type":"assistant.message",broken\n');
    const bad = await ingestFile(db, badPath, SALT);
    expect(bad.driftErrors.length).toBeGreaterThan(0);
    expect(getIngestedFileState(db, badPath)).toBeUndefined();
    expect(getIngestedFileState(db, transcriptPath)).toBeDefined();
    db.close();
  });
});
