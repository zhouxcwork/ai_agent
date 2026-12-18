import { describe, expect, it } from 'vitest';
import { sanitizeString, sanitizeValue, StreamingSanitizer } from '../src/sanitizer.js';

describe('TraceSanitizer (T12, T16)', () => {
  it('T12: masks nested api_key, Bearer token, and absolute paths across OS', () => {
    const raw = {
      api_key: 'sk-1234567890abcdef',
      nested: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret',
        workspace: '/Users/alice/projects/homework/chatpter05/codebase',
        winPath: 'C:\\Users\\alice\\work\\demo',
      },
      text: 'DEEPSEEK_API_KEY=sk-secret9876543210 in /home/bob/app',
    };
    const clean = sanitizeValue(raw);
    const serialized = JSON.stringify(clean);
    expect(serialized).not.toContain('sk-1234567890abcdef');
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(serialized).not.toContain('/Users/alice');
    expect(serialized).not.toContain('C:\\Users\\alice');
    expect(serialized).not.toContain('/home/bob');
    expect(serialized).not.toContain('sk-secret9876543210');
  });

  it('T16 & T21: StreamingSanitizer never leaks secret at ANY split position or char-by-char', () => {
    const secret = 'sk-0123456789abcdef9876543210';
    const full = `prefix ${secret} suffix`;

    // 测试所有单切分点（重点覆盖前半段已满足 12 字符正则长度时的尾部泄露）
    for (let split = 1; split < full.length; split += 1) {
      const streamer = new StreamingSanitizer();
      const p1 = streamer.push(full.slice(0, split));
      const p2 = streamer.push(full.slice(split));
      const p3 = streamer.flush();
      for (const piece of [p1, p2, p3]) {
        expect(piece).not.toContain('9876543210');
        expect(piece).not.toContain('0123456789');
      }
      const combined = p1 + p2 + p3;
      expect(combined).toContain('sk-***');
      expect(combined).not.toContain('9876543210');
    }

    // 逐字符流式输入
    const charStreamer = new StreamingSanitizer();
    let charOut = '';
    for (const ch of `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 done`) {
      const chunk = charStreamer.push(ch);
      expect(chunk).not.toContain('abcdef123456');
      charOut += chunk;
    }
    charOut += charStreamer.flush();
    expect(charOut).toContain('Bearer ***');
    expect(charOut).not.toContain('abcdef123456');
    expect(sanitizeString('normal text')).toBe('normal text');
  });

  it('T29 & T30: StreamingSanitizer matches sanitizeString for spaced env assignments and JSON passwords char-by-char', () => {
    const cases = [
      {
        full: 'env: DEEPSEEK_API_KEY = FAKE_SECRET_VAL ok',
        forbidden: ['FAKE_SECRET_VAL'],
      },
      {
        full: 'env: DEEPSEEK_API_KEY = "FAKE SPACE VAL" ok',
        forbidden: ['FAKE SPACE VAL', 'SPACE'],
      },
      {
        full: 'payload {"password":"FAKE VALUE"} end',
        forbidden: ['FAKE VALUE', 'FAKE', 'VALUE'],
      },
      {
        full: 'payload {"password" : "MY SECRET PASS"} end',
        forbidden: ['MY SECRET PASS', 'SECRET'],
      },
    ];

    for (const { full, forbidden } of cases) {
      const expected = sanitizeString(full);

      // 1. 逐字符流式输出对照
      const charStreamer = new StreamingSanitizer();
      let charOut = '';
      for (const ch of full) {
        const chunk = charStreamer.push(ch);
        for (const f of forbidden) {
          expect(chunk).not.toContain(f);
        }
        charOut += chunk;
      }
      const tail = charStreamer.flush();
      for (const f of forbidden) {
        expect(tail).not.toContain(f);
      }
      charOut += tail;
      expect(charOut).toBe(expected);

      // 2. 任意单点切分对照
      for (let split = 1; split < full.length; split += 1) {
        const s = new StreamingSanitizer();
        const p1 = s.push(full.slice(0, split));
        const p2 = s.push(full.slice(split));
        const p3 = s.flush();
        for (const piece of [p1, p2, p3]) {
          for (const f of forbidden) {
            expect(piece).not.toContain(f);
          }
        }
        expect(p1 + p2 + p3).toBe(expected);
      }
    }
  });

  it('T35 & T37: handles escaped quotes in JSON secrets and streams unspaced Chinese text in real time', () => {
    // T35: 含转义引号、反斜杠及换行的敏感 JSON / 环境变量
    const escapedCases = [
      { full: 'resp {"password":"FAKE\\" TAIL"} ok', forbidden: ['FAKE', 'TAIL'] },
      { full: 'resp {"secret":"LINE1\\\\nLINE2"} ok', forbidden: ['LINE1', 'LINE2'] },
      { full: 'env DEEPSEEK_API_KEY = "QUOTED\\" SECRET" ok', forbidden: ['QUOTED', 'SECRET'] },
      { full: 'json {"password":"中文 密码"} ok', forbidden: ['中文 密码', '密码'] },
      { full: 'path /Users/张三/secret-repo/a.ts ok', forbidden: ['/Users/张三'] },
    ];
    for (const { full, forbidden } of escapedCases) {
      const expected = sanitizeString(full);
      for (const f of forbidden) {
        expect(expected).not.toContain(f);
      }
      const charStreamer = new StreamingSanitizer();
      let out = '';
      for (const ch of full) {
        const chunk = charStreamer.push(ch);
        for (const f of forbidden) {
          expect(chunk).not.toContain(f);
        }
        out += chunk;
      }
      out += charStreamer.flush();
      expect(out).toBe(expected);
    }

    // T37: 普通无空格中文在 flush() 之前即应持续产生安全增量
    const zh = '中文模型正常回复没有空格。';
    const zhStreamer = new StreamingSanitizer();
    let emittedBeforeFlush = 0;
    let combined = '';
    for (const ch of zh) {
      const chunk = zhStreamer.push(ch);
      if (chunk.length > 0) emittedBeforeFlush += 1;
      combined += chunk;
    }
    expect(emittedBeforeFlush).toBeGreaterThan(0);
    combined += zhStreamer.flush();
    expect(combined).toBe(zh);
  });

  it('truncates deeply nested objects (>20 levels) instead of returning raw unsanitized secrets', () => {
    let deep: Record<string, unknown> = { api_key: 'sk-deepsecret1234567890' };
    for (let i = 0; i < 25; i += 1) {
      deep = { child: deep };
    }
    const clean = sanitizeValue(deep);
    const serialized = JSON.stringify(clean);
    expect(serialized).toContain('[truncated: max depth exceeded]');
    expect(serialized).not.toContain('sk-deepsecret1234567890');
  });
});
