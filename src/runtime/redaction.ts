import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import { getDb } from '@/db/migrate.js';

function hashText(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

// Known credentials cover arbitrary provider-specific formats that pattern
// detectors cannot infer. Never persist or print the registered values.
const knownSecrets = new Set<string>();
export function registerKnownSecret(secret: string): void {
  if (secret.length >= 8) knownSecrets.add(secret);
}
export function unregisterKnownSecret(secret: string): void { knownSecrets.delete(secret); }
function configuredSecrets(): string[] {
  const env = Object.entries(process.env)
    .filter(([key]) => (/(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|ENCRYPTION_KEY|ACCESS_KEY_ID|SECRET_ACCESS_KEY)$/i.test(key) || /^AUTOORG_API_KEY_/i.test(key)))
    .map(([, value]) => value ?? '').filter(value => value.length >= 8);
  return [...new Set([...knownSecrets, ...env])].sort((a, b) => b.length - a.length);
}

interface Detector {
  detector: string;
  type: string;
  /**
   * A FACTORY, not a shared regex instance. A module-level `/g` regex carries
   * mutable `lastIndex` state between calls, so `.test()` skips matches on
   * alternating invocations — that silently let secrets through. Always build a
   * fresh regex per call.
   */
  build: () => RegExp;
  replacement: string;
}

// Order matters: the most specific pattern must run first, otherwise
// `sk-ant-...` is swallowed by the generic OpenAI shape and mislabelled in the
// audit log.
const DETECTORS: Detector[] = [
  {
    detector: 'secret',
    type: 'anthropic_key',
    build: () => /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:ANTHROPIC_KEY]',
  },
  {
    detector: 'secret',
    type: 'openai_key',
    build: () => /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED:OPENAI_KEY]',
  },
  {
    detector: 'token',
    type: 'github_token',
    build: () => /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    detector: 'token',
    type: 'github_fine_grained_token',
    build: () => /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    detector: 'secret',
    type: 'google_api_key',
    build: () => /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: '[REDACTED:GOOGLE_API_KEY]',
  },
  {
    detector: 'token',
    type: 'slack_token',
    build: () => /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: '[REDACTED:SLACK_TOKEN]',
  },
  {
    detector: 'token',
    type: 'slack_webhook',
    build: () => /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+/g,
    replacement: '[REDACTED:SLACK_WEBHOOK]',
  },
  {
    detector: 'token',
    type: 'aws_access_key',
    build: () => /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:AWS_ACCESS_KEY]',
  },
  {
    detector: 'secret',
    type: 'aws_secret_access_key',
    // Context-aware: a bare 40-char base64ish string is too ambiguous, but the
    // assigned value of aws_secret_access_key / AWS_SECRET_ACCESS_KEY is not.
    build: () => /(?<=(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY)["']?\s*[=:]\s*["']?)[A-Za-z0-9/+]{40}(?=["']?(?:\s|$|&|;))/g,
    replacement: '[REDACTED:AWS_SECRET_ACCESS_KEY]',
  },
  {
    detector: 'private_key',
    type: 'private_key_block',
    build: () => /-----BEGIN[\s\S]*?PRIVATE KEY-----[\s\S]*?-----END[\s\S]*?PRIVATE KEY-----/g,
    replacement: '[REDACTED:PRIVATE_KEY]',
  },
  {
    detector: 'pii',
    type: 'email',
    build: () => /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: '[REDACTED:EMAIL]',
  },
];

export interface RedactResult {
  text: string;
  redacted: boolean;
  eventCount: number;
}

export interface RedactOptions {
  cycleNumber?: number;
  channel: 'transcript' | 'memory' | 'artifact' | 'log' | 'output';
  artifactPath?: string;
}

export class RedactionFilter {
  /**
   * @param runId  Run to attribute redaction events to.
   * @param persist When false, `redact()` never touches the database. Used by
   *   `redactOnly()` and by callers that only want the cleaned text.
   */
  constructor(private runId: string, private persist: boolean = true) {}

  redact(text: string, opts: RedactOptions): RedactResult {
    if (!text) return { text, redacted: false, eventCount: 0 };

    let out = text;
    const beforeHash = hashText(text);
    const events: Array<{ detector: string; findingType: string; replacement: string }> = [];

    for (const rule of DETECTORS) {
      // Fresh instance per call — never reuse a stateful /g regex.
      const matches = out.match(rule.build());
      if (!matches || matches.length === 0) continue;

      out = out.replace(rule.build(), rule.replacement);
      for (let i = 0; i < matches.length; i++) {
        events.push({
          detector: rule.detector,
          findingType: rule.type,
          replacement: rule.replacement,
        });
      }
    }

    for (const secret of configuredSecrets()) {
      if (!out.includes(secret)) continue;
      const count = out.split(secret).length - 1;
      out = out.split(secret).join('[REDACTED:CONFIGURED_SECRET]');
      for (let i = 0; i < count; i++) events.push({ detector: 'secret', findingType: 'configured_secret', replacement: '[REDACTED:CONFIGURED_SECRET]' });
    }

    const afterHash = hashText(out);

    if (this.persist && events.length > 0) {
      this.recordEvents(events, beforeHash, afterHash, opts);
    }

    return {
      text: out,
      redacted: events.length > 0,
      eventCount: events.length,
    };
  }

  /**
   * Audit logging must never break the caller. Redaction runs on every LLM
   * response, so a logging failure used to abort the whole cycle: it took down
   * an agent run whenever its output happened to contain an email address.
   */
  private recordEvents(
    events: Array<{ detector: string; findingType: string; replacement: string }>,
    beforeHash: string,
    afterHash: string,
    opts: RedactOptions
  ): void {
    let db: ReturnType<typeof getDb> | null = null;
    try {
      db = getDb();
      const stmt = db.prepare(`
        INSERT INTO redaction_events
        (id, run_id, cycle_number, channel, artifact_path, detector, finding_type, replacement, before_hash, after_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const write = db.transaction(() => {
        for (const ev of events) {
          stmt.run(
            `red_${nanoid(10)}`,
            this.runId,
            opts.cycleNumber ?? null,
            opts.channel,
            opts.artifactPath ?? null,
            ev.detector,
            ev.findingType,
            ev.replacement,
            beforeHash,
            afterHash
          );
        }
      });
      write();
    } catch (err) {
      console.warn(
        `[redaction] failed to record ${events.length} redaction event(s): ` +
        `${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      try { db?.close(); } catch { /* already closed */ }
    }
  }

  /** Redact without touching the database — useful for tests and previews. */
  static redactOnly(text: string): RedactResult {
    return new RedactionFilter('dry_run', false).redact(text, { channel: 'output' });
  }
}
