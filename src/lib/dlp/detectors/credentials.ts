/**
 * Well-known credential formats. Every pattern carries literal keywords that
 * gate it, uses bounded quantifiers on a single character class, and has no
 * ambiguous alternation, so each scan is linear in the text length.
 */
import type { DlpSpanSink } from "../types";

interface TokenPattern {
  id: string;
  keywords: string[];
  pattern: RegExp;
  /** Capture group holding the secret; 0 = whole match. */
  group?: number;
  caseInsensitiveKeywords?: boolean;
}

const TOKEN_PATTERNS: TokenPattern[] = [
  {
    id: "aws-access-key",
    keywords: ["AKIA", "ASIA", "ABIA", "ACCA"],
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "github-token",
    keywords: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_"],
    pattern: /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g,
  },
  {
    id: "github-pat",
    keywords: ["github_pat_"],
    pattern: /\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g,
  },
  {
    id: "gitlab-token",
    keywords: ["glpat-"],
    pattern: /\bglpat-[A-Za-z0-9_-]{20,255}/g,
  },
  {
    id: "slack-token",
    keywords: ["xox"],
    pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,255}/g,
  },
  {
    id: "anthropic-key",
    keywords: ["sk-ant-"],
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,512}/g,
  },
  {
    id: "openai-key",
    keywords: ["sk-"],
    pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,512}/g,
  },
  {
    id: "google-api-key",
    keywords: ["AIza"],
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: "stripe-key",
    keywords: ["sk_live_", "sk_test_", "rk_live_", "rk_test_"],
    pattern: /\b[rs]k_(?:live|test)_[0-9A-Za-z]{16,255}\b/g,
  },
  {
    id: "jwt",
    keywords: ["eyJ"],
    pattern: /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{8,4096}/g,
  },
  {
    id: "bearer-token",
    keywords: ["bearer"],
    caseInsensitiveKeywords: true,
    pattern: /\bbearer[ \t]+([A-Za-z0-9._~+/=-]{16,4096})/gi,
    group: 1,
  },
  {
    id: "basic-auth",
    keywords: ["authorization"],
    caseInsensitiveKeywords: true,
    pattern: /\bauthorization:[ \t]*basic[ \t]+([A-Za-z0-9+/]{8,4096}={0,2})/gi,
    group: 1,
  },
];

const PEM_BEGIN = "-----BEGIN ";
const PEM_HEADER = /-----BEGIN ((?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?)-----/y;
/** A private key block longer than this is not a key; stop looking for its end. */
const PEM_MAX_BODY = 16384;

const PEM_END = "-----END ";

function detectPemPrivateKeys(text: string, sink: DlpSpanSink): void {
  // Both cursors only move forward, so many BEGIN lines without an END stay linear.
  let endCursor = text.indexOf(PEM_END);
  let index = text.indexOf(PEM_BEGIN);
  while (index >= 0) {
    PEM_HEADER.lastIndex = index;
    const header = PEM_HEADER.exec(text);
    if (!header) {
      index = text.indexOf(PEM_BEGIN, index + PEM_BEGIN.length);
      continue;
    }
    const bodyStart = index + header[0].length;
    while (endCursor >= 0 && endCursor < bodyStart)
      endCursor = text.indexOf(PEM_END, endCursor + 1);
    if (endCursor < 0) return;
    const footer = `${PEM_END}${header[1]}-----`;
    const footerIndex = endCursor;
    if (footerIndex - bodyStart > PEM_MAX_BODY || !text.startsWith(footer, footerIndex)) {
      index = text.indexOf(PEM_BEGIN, bodyStart);
      continue;
    }
    // Keep header/footer readable; mask the key material between them, trimming the
    // surrounding line breaks (raw "\n" or JSON-escaped "\\n") so the layout survives.
    let start = bodyStart;
    let end = footerIndex;
    const body = text.slice(start, end);
    const leading = /^(?:\s|\\n|\\r)+/.exec(body);
    const trailing = /(?:\s|\\n|\\r)+$/.exec(body);
    if (leading) start += leading[0].length;
    if (trailing) end -= trailing[0].length;
    if (end > start) {
      sink({
        start,
        end,
        type: "SECRET",
        priority: 40,
        detector: "pem-private-key",
        value: text.slice(start, end),
      });
    }
    index = text.indexOf(PEM_BEGIN, footerIndex + footer.length);
  }
}

export function createCredentialsDetector() {
  return {
    id: "credentials",
    detect(text: string, sink: DlpSpanSink): void {
      let lowerText: string | null = null;
      for (const token of TOKEN_PATTERNS) {
        const haystack = token.caseInsensitiveKeywords ? (lowerText ??= text.toLowerCase()) : text;
        if (!token.keywords.some((keyword) => haystack.includes(keyword))) continue;
        token.pattern.lastIndex = 0;
        for (const match of text.matchAll(token.pattern)) {
          const value = match[token.group ?? 0];
          if (!value) continue;
          const start = (match.index ?? 0) + match[0].length - value.length;
          sink({
            start,
            end: start + value.length,
            type: "SECRET",
            priority: 35,
            detector: token.id,
            value,
          });
        }
      }
      if (text.includes(PEM_BEGIN)) detectPemPrivateKeys(text, sink);
    },
  };
}
