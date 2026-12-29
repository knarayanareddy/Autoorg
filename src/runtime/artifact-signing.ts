import { readFile } from 'node:fs/promises';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { nanoid } from 'nanoid';
import { getDb } from '@/db/migrate.js';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * OWASP A08: a missing signing key used to fall back to the literal
 * `'internal-default-secret'`, so anyone who read the source could forge a
 * valid signature for any artifact. There is no default anymore — a missing or
 * empty `AUTOORG_SIGNING_SECRET` is a hard failure.
 */
function signingSecret(): string {
  const secret = process.env.AUTOORG_SIGNING_SECRET;
  if (!secret) {
    throw new Error(
      'AUTOORG_SIGNING_SECRET is not set. Refusing to sign or verify artifacts ' +
      'without a key — generate one (e.g. `openssl rand -hex 32`) before starting AutoOrg.'
    );
  }
  return secret;
}

/** Startup guard: fail hard when the signing key is missing or empty. */
export function assertSigningConfigured(): void {
  signingSecret();
}

/**
 * Keyed signature (HMAC-SHA256) over the content digest. The previous
 * construction was `sha256(digest + secret)`, a plain hash vulnerable to
 * length-extension and key-recovery attacks.
 */
export const SIGNATURE_VERSION = 'hmac-sha256-v1';
export const LEGACY_SIGNATURE_VERSION = 'legacy-sha256';

function signDigest(digest: string): string {
  return createHmac('sha256', signingSecret()).update(digest).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export class ArtifactSigner {
  async signFile(opts: {
    runId: string;
    artifactPath: string;
    artifactKind: string;
    mimeType?: string;
    actionId?: string;
    parentSha256?: string;
  }) {
    const buf = await readFile(opts.artifactPath);
    const digest = sha256(buf);
    const signature = signDigest(digest);

    const db = getDb();
    db.prepare(`
      INSERT INTO artifact_manifests
      (id, run_id, action_id, artifact_path, artifact_kind, mime_type, bytes, sha256, parent_sha256, signature, signature_version, signer, immutable)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      `am_${nanoid(10)}`,
      opts.runId,
      opts.actionId ?? null,
      opts.artifactPath,
      opts.artifactKind,
      opts.mimeType ?? 'application/octet-stream',
      buf.byteLength,
      digest,
      opts.parentSha256 ?? null,
      signature,
      SIGNATURE_VERSION,
      process.env.AUTOORG_INSTANCE_NAME ?? 'default-instance'
    );
    db.close();

    return { sha256: digest, signature };
  }

  /**
   * Verify a file against its latest manifest. Pass `runId` to scope the
   * lookup to a single run so a manifest from another run cannot be used.
   */
  async verifyFile(artifactPath: string, runId?: string) {
    const buf = await readFile(artifactPath);
    const digest = sha256(buf);

    const db = getDb();
    const row = (runId
      ? db.prepare(`
          SELECT sha256, signature, signature_version
          FROM artifact_manifests
          WHERE artifact_path = ? AND run_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `).get(artifactPath, runId)
      : db.prepare(`
          SELECT sha256, signature, signature_version
          FROM artifact_manifests
          WHERE artifact_path = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `).get(artifactPath)) as
      | { sha256: string; signature: string; signature_version: string }
      | undefined;
    db.close();

    if (!row) return { ok: false, reason: 'No manifest found' };
    if (row.signature_version !== SIGNATURE_VERSION) {
      return {
        ok: false,
        reason: 'Legacy signature scheme; re-sign this artifact with ArtifactSigner.signFile()',
      };
    }

    const digestMatches = safeEqualHex(row.sha256, digest);
    const signatureMatches = safeEqualHex(row.signature, signDigest(digest));
    const valid = digestMatches && signatureMatches;
    return {
      ok: valid,
      reason: valid ? 'verified' : !digestMatches ? 'digest mismatch' : 'signature mismatch'
    };
  }

  signObject(obj: unknown) {
    const text = JSON.stringify(obj, null, 2);
    const digest = createHash('sha256').update(text).digest('hex');
    return { digest, signature: signDigest(digest) };
  }
}
