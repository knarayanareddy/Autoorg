-- Track which signing scheme produced artifact_manifests.signature.
-- Existing rows used sha256(digest + secret) and are marked legacy-sha256;
-- verification can then tell operators to re-sign instead of reporting a
-- confusing digest/signature mismatch.
ALTER TABLE artifact_manifests ADD COLUMN signature_version TEXT NOT NULL DEFAULT 'legacy-sha256';
