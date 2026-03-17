import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  extractTokenViaBinaryRead,
  readTokenFromShellContent,
  renderBrowserDoctorReport,
  upsertShellToken,
  readTomlConfigToken,
  upsertTomlConfigToken,
  upsertJsonConfigToken,
} from './doctor.js';

// Extension ID prefix embedded in LevelDB entries
const EXT_PREFIX = 'mmlmfjh';
const TOKEN_RE = /([A-Za-z0-9_-]{40,50})/;

// Build a 40-char base64url token from 30 deterministic bytes (passes validateBase64urlToken)
function makeToken(fillByte: number): string {
  return Buffer.alloc(30, fillByte).toString('base64url');
}

// Build a Buffer that mimics a LevelDB file entry containing the given token
function makeLevelDbEntry(token: string): Buffer {
  return Buffer.from(`\x00data${EXT_PREFIX}monkocbjadbfplnigmagldckm\x00${token}\x00`, 'latin1');
}

// Regression: after token rotation the new token lands in the WAL (.log),
// but old SSTables (.ldb) keep the previous token. Compaction can give .ldb
// a newer mtime, so mtime-based sorting returns the stale token instead.
describe('extractTokenViaBinaryRead file ordering', () => {
  let tmpDir = '';

  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prefers .log over .ldb even when .ldb has a newer mtime', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-leveldb-'));
    const oldToken = makeToken(0x01);
    const newToken = makeToken(0x02);

    // Old token in a .ldb SSTable
    const ldbPath = path.join(tmpDir, '000001.ldb');
    fs.writeFileSync(ldbPath, makeLevelDbEntry(oldToken));

    // New token in the WAL (.log)
    const logPath = path.join(tmpDir, '000002.log');
    fs.writeFileSync(logPath, makeLevelDbEntry(newToken));

    // Simulate the bug: give .ldb a newer mtime (as happens after compaction)
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(ldbPath, future, future);

    expect(extractTokenViaBinaryRead(tmpDir, TOKEN_RE)).toBe(newToken);
  });

  it('prefers higher-numbered .log when multiple .log files exist', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-leveldb-'));
    const oldToken = makeToken(0x01);
    const newToken = makeToken(0x02);

    const oldLogPath = path.join(tmpDir, '000001.log');
    fs.writeFileSync(oldLogPath, makeLevelDbEntry(oldToken));

    const newLogPath = path.join(tmpDir, '000003.log');
    fs.writeFileSync(newLogPath, makeLevelDbEntry(newToken));

    // Give old .log a newer mtime
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(oldLogPath, future, future);

    expect(extractTokenViaBinaryRead(tmpDir, TOKEN_RE)).toBe(newToken);
  });

  it('prefers higher-numbered .ldb when no .log file has a token', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-leveldb-'));
    const oldToken = makeToken(0x01);
    const newToken = makeToken(0x02);

    fs.writeFileSync(path.join(tmpDir, '000001.ldb'), makeLevelDbEntry(oldToken));
    fs.writeFileSync(path.join(tmpDir, '000005.ldb'), makeLevelDbEntry(newToken));

    expect(extractTokenViaBinaryRead(tmpDir, TOKEN_RE)).toBe(newToken);
  });

  it('returns the last token when a single WAL file has multiple versions', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-leveldb-'));
    const oldToken = makeToken(0x01);
    const newToken = makeToken(0x02);

    // Simulate a WAL file that recorded the old value first, then a rotation
    // appended the new value — both entries exist in the same file.
    const combined = Buffer.concat([makeLevelDbEntry(oldToken), makeLevelDbEntry(newToken)]);
    fs.writeFileSync(path.join(tmpDir, '000001.log'), combined);

    expect(extractTokenViaBinaryRead(tmpDir, TOKEN_RE)).toBe(newToken);
  });

  it('returns null when no entry contains the extension prefix', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-leveldb-'));
    fs.writeFileSync(path.join(tmpDir, '000001.log'), Buffer.from('no token here'));

    expect(extractTokenViaBinaryRead(tmpDir, TOKEN_RE)).toBeNull();
  });
});

describe('shell token helpers', () => {
  it('reads token from shell export', () => {
    expect(readTokenFromShellContent('export PLAYWRIGHT_MCP_EXTENSION_TOKEN="abc123"\n')).toBe('abc123');
  });

  it('appends token export when missing', () => {
    const next = upsertShellToken('export PATH="/usr/bin"\n', 'abc123');
    expect(next).toContain('export PLAYWRIGHT_MCP_EXTENSION_TOKEN="abc123"');
  });

  it('replaces token export when present', () => {
    const next = upsertShellToken('export PLAYWRIGHT_MCP_EXTENSION_TOKEN="old"\n', 'new');
    expect(next).toContain('export PLAYWRIGHT_MCP_EXTENSION_TOKEN="new"');
    expect(next).not.toContain('"old"');
  });
});

describe('toml token helpers', () => {
  it('reads token from playwright env section', () => {
    const content = `
[mcp_servers.playwright.env]
PLAYWRIGHT_MCP_EXTENSION_TOKEN = "abc123"
`;
    expect(readTomlConfigToken(content)).toBe('abc123');
  });

  it('updates token inside existing env section', () => {
    const content = `
[mcp_servers.playwright.env]
PLAYWRIGHT_MCP_EXTENSION_TOKEN = "old"
`;
    const next = upsertTomlConfigToken(content, 'new');
    expect(next).toContain('PLAYWRIGHT_MCP_EXTENSION_TOKEN = "new"');
    expect(next).not.toContain('"old"');
  });

  it('creates env section when missing', () => {
    const content = `
[mcp_servers.playwright]
type = "stdio"
`;
    const next = upsertTomlConfigToken(content, 'abc123');
    expect(next).toContain('[mcp_servers.playwright.env]');
    expect(next).toContain('PLAYWRIGHT_MCP_EXTENSION_TOKEN = "abc123"');
  });
});

describe('json token helpers', () => {
  it('writes token into standard mcpServers config', () => {
    const next = upsertJsonConfigToken(JSON.stringify({
      mcpServers: {
        playwright: {
          command: 'npx',
          args: ['-y', '@playwright/mcp@latest', '--extension'],
        },
      },
    }), 'abc123');
    const parsed = JSON.parse(next);
    expect(parsed.mcpServers.playwright.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN).toBe('abc123');
  });

  it('writes token into opencode mcp config', () => {
    const next = upsertJsonConfigToken(JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        playwright: {
          command: ['npx', '-y', '@playwright/mcp@latest', '--extension'],
          enabled: true,
          type: 'local',
        },
      },
    }), 'abc123');
    const parsed = JSON.parse(next);
    expect(parsed.mcp.playwright.environment.PLAYWRIGHT_MCP_EXTENSION_TOKEN).toBe('abc123');
  });

  it('creates standard mcpServers format for empty file (not OpenCode)', () => {
    const next = upsertJsonConfigToken('', 'abc123');
    const parsed = JSON.parse(next);
    expect(parsed.mcpServers.playwright.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN).toBe('abc123');
    expect(parsed.mcp).toBeUndefined();
  });

  it('creates OpenCode format when filePath contains opencode', () => {
    const next = upsertJsonConfigToken('', 'abc123', '/home/user/.config/opencode/opencode.json');
    const parsed = JSON.parse(next);
    expect(parsed.mcp.playwright.environment.PLAYWRIGHT_MCP_EXTENSION_TOKEN).toBe('abc123');
    expect(parsed.mcpServers).toBeUndefined();
  });

  it('creates standard format when filePath is claude.json', () => {
    const next = upsertJsonConfigToken('', 'abc123', '/home/user/.claude.json');
    const parsed = JSON.parse(next);
    expect(parsed.mcpServers.playwright.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN).toBe('abc123');
  });
});

describe('fish shell support', () => {
  it('generates fish set -gx syntax for fish config path', () => {
    const next = upsertShellToken('', 'abc123', '/home/user/.config/fish/config.fish');
    expect(next).toContain('set -gx PLAYWRIGHT_MCP_EXTENSION_TOKEN "abc123"');
    expect(next).not.toContain('export');
  });

  it('replaces existing fish set line', () => {
    const content = 'set -gx PLAYWRIGHT_MCP_EXTENSION_TOKEN "old"\n';
    const next = upsertShellToken(content, 'new', '/home/user/.config/fish/config.fish');
    expect(next).toContain('set -gx PLAYWRIGHT_MCP_EXTENSION_TOKEN "new"');
    expect(next).not.toContain('"old"');
  });

  it('appends fish syntax to existing fish config', () => {
    const content = 'set -gx PATH /usr/bin\n';
    const next = upsertShellToken(content, 'abc123', '/home/user/.config/fish/config.fish');
    expect(next).toContain('set -gx PLAYWRIGHT_MCP_EXTENSION_TOKEN "abc123"');
    expect(next).toContain('set -gx PATH /usr/bin');
  });

  it('uses export syntax for zshrc even with filePath', () => {
    const next = upsertShellToken('', 'abc123', '/home/user/.zshrc');
    expect(next).toContain('export PLAYWRIGHT_MCP_EXTENSION_TOKEN="abc123"');
    expect(next).not.toContain('set -gx');
  });
});

describe('doctor report rendering', () => {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

  it('renders OK-style report when tokens match', () => {
    const text = strip(renderBrowserDoctorReport({
      envToken: 'abc123',
      envFingerprint: 'fp1',
      extensionToken: 'abc123',
      extensionFingerprint: 'fp1',
      extensionInstalled: true,
      extensionBrowsers: ['Chrome'],
      shellFiles: [{ path: '/tmp/.zshrc', exists: true, token: 'abc123', fingerprint: 'fp1' }],
      configs: [{ path: '/tmp/mcp.json', exists: true, format: 'json', token: 'abc123', fingerprint: 'fp1', writable: true }],
      recommendedToken: 'abc123',
      recommendedFingerprint: 'fp1',
      warnings: [],
      issues: [],
    }));

    expect(text).toContain('[OK] Extension installed (Chrome)');
    expect(text).toContain('[OK] Environment token: configured (fp1)');
    expect(text).toContain('[OK] /tmp/mcp.json');
    expect(text).toContain('configured (fp1)');
  });

  it('renders MISMATCH-style report when fingerprints differ', () => {
    const text = strip(renderBrowserDoctorReport({
      envToken: 'abc123',
      envFingerprint: 'fp1',
      extensionToken: null,
      extensionFingerprint: null,
      extensionInstalled: false,
      extensionBrowsers: [],
      shellFiles: [{ path: '/tmp/.zshrc', exists: true, token: 'def456', fingerprint: 'fp2' }],
      configs: [{ path: '/tmp/mcp.json', exists: true, format: 'json', token: 'abc123', fingerprint: 'fp1', writable: true }],
      recommendedToken: 'abc123',
      recommendedFingerprint: 'fp1',
      warnings: [],
      issues: ['Detected inconsistent Playwright MCP tokens across env/config files.'],
    }));

    expect(text).toContain('[MISSING] Extension not installed in any browser');
    expect(text).toContain('[MISMATCH] Environment token: configured (fp1)');
    expect(text).toContain('[MISMATCH] /tmp/.zshrc');
    expect(text).toContain('configured (fp2)');
    expect(text).toContain('[MISMATCH] Recommended token fingerprint: fp1');
  });

  it('renders connectivity OK when live test succeeds', () => {
    const text = strip(renderBrowserDoctorReport({
      envToken: 'abc123',
      envFingerprint: 'fp1',
      extensionToken: 'abc123',
      extensionFingerprint: 'fp1',
      extensionInstalled: true,
      extensionBrowsers: ['Chrome'],
      shellFiles: [],
      configs: [],
      recommendedToken: 'abc123',
      recommendedFingerprint: 'fp1',
      connectivity: { ok: true, durationMs: 1234 },
      warnings: [],
      issues: [],
    }));

    expect(text).toContain('[OK] Browser connectivity: connected in 1.2s');
  });

  it('renders connectivity WARN when not tested', () => {
    const text = strip(renderBrowserDoctorReport({
      envToken: 'abc123',
      envFingerprint: 'fp1',
      extensionToken: 'abc123',
      extensionFingerprint: 'fp1',
      extensionInstalled: true,
      extensionBrowsers: ['Chrome'],
      shellFiles: [],
      configs: [],
      recommendedToken: 'abc123',
      recommendedFingerprint: 'fp1',
      warnings: [],
      issues: [],
    }));

    expect(text).toContain('[WARN] Browser connectivity: not tested (use --live)');
  });
});

