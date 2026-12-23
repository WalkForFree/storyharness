import { describe, expect, it } from 'bun:test';
import { readSse } from '../src/api/sse';

function streamed(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { headers: { 'Content-Type': 'text/event-stream' } });
}

describe('POST SSE parser', () => {
  it('joins frames split at arbitrary chunk boundaries', async () => {
    const frames: Array<{ event: string; data: unknown }> = [];
    await readSse(streamed(['event: tok', 'en\ndata: {"token":"hel', 'lo"}\n\nevent: unit_ready\ndata: {"unit_id":"unit_01","text":"hello"}\n\n']), (frame) => frames.push(frame));
    expect(frames).toEqual([{ event: 'token', data: { token: 'hello' } }, { event: 'unit_ready', data: { unit_id: 'unit_01', text: 'hello' } }]);
  });

  it('handles CRLF frames and all harness event types', async () => {
    const frames: Array<{ event: string; data: unknown }> = [];
    const raw = [
      'event: token\r\ndata: {"token":"ink"}\r\n\r\n',
      'event: unit_ready\r\ndata: {"unit_id":"unit_02"}\r\n\r\n',
      'event: signals\r\ndata: {"plot_significance":"minor","events":[]}\r\n\r\n',
      'event: status\r\ndata: {"status":"complete"}\r\n\r\n',
      'event: error\r\ndata: {"message":"failed"}\r\n\r\n',
    ].join('');
    await readSse(streamed([raw.slice(0, 11), raw.slice(11, 47), raw.slice(47)]), (frame) => frames.push(frame));
    expect(frames.map((frame) => frame.event)).toEqual(['token', 'unit_ready', 'signals', 'status', 'error']);
    expect(frames[0]?.data).toEqual({ token: 'ink' });
    expect(frames[2]?.data).toEqual({ plot_significance: 'minor', events: [] });
    expect(frames[4]?.data).toEqual({ message: 'failed' });
  });

  it('throws on premature EOF when expected terminal event is missing', async () => {
    const frames: Array<{ event: string; data: unknown }> = [];
    await expect(
      readSse(
        streamed(['event: token\ndata: {"token":"partial"}\n\n']),
        (frame) => frames.push(frame),
        undefined,
        { expectTerminalEvents: ['unit_ready', 'error'] }
      )
    ).rejects.toThrow(/Stream ended unexpectedly before completion/i);
    expect(frames).toHaveLength(1);
  });

  it('surfaces structured error bodies on non-2xx SSE responses', async () => {
    const res = new Response(
      JSON.stringify({ error: { code: 'VALIDATION_ERROR', phase: 'turn', message: 'bad turn payload' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
    await expect(readSse(res, () => undefined)).rejects.toThrow('bad turn payload');
  });
});
