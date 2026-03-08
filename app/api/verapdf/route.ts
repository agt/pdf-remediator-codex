import { NextRequest, NextResponse } from 'next/server';
import { normalizeVerapdfPayload } from '@/lib/verapdf/normalize';
import { rateLimit } from '@/lib/rate-limit';
import type { VerapdfResult } from '@/lib/verapdf/types';
import { logRequest, logTrace, newTraceId, jsonByteLength } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const DEFAULT_VERAPDF_TIMEOUT_MS = 120_000;
const DEFAULT_VERAPDF_PROFILE = 'ua1';
const DEFAULT_LOCAL_VERAPDF_URL = 'http://127.0.0.1:8081';
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;

function getConfiguredTimeoutMs(): number {
  const raw = Number(process.env.VERAPDF_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_VERAPDF_TIMEOUT_MS;
  return Math.min(raw, 600_000);
}

function getConfiguredProfile(): string {
  const raw = process.env.VERAPDF_VALIDATION_PROFILE?.trim();
  return raw || DEFAULT_VERAPDF_PROFILE;
}

function resolveValidationUrl(serviceUrl: string, profile: string): string {
  const parsed = new URL(serviceUrl);
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const encodedProfile = encodeURIComponent(profile);

  if (/\/api\/validate\/[^/]+$/i.test(normalizedPath)) {
    parsed.pathname = normalizedPath;
    return parsed.toString();
  }

  if (/\/api\/validate$/i.test(normalizedPath)) {
    parsed.pathname = `${normalizedPath}/${encodedProfile}`;
    return parsed.toString();
  }

  parsed.pathname = `${normalizedPath}/api/validate/${encodedProfile}`.replace(/\/{2,}/g, '/');
  return parsed.toString();
}

function resolveServiceUrl(): { url?: string; source: 'env' | 'dev-default' | 'none' } {
  const configured = process.env.VERAPDF_SERVICE_URL?.trim();
  if (configured) return { url: configured, source: 'env' };

  if (process.env.NODE_ENV === 'development') {
    return { url: DEFAULT_LOCAL_VERAPDF_URL, source: 'dev-default' };
  }

  return { source: 'none' };
}

function notConfiguredReason(): string {
  if (process.env.NODE_ENV === 'development') {
    return 'veraPDF service is not configured (set VERAPDF_SERVICE_URL). In development, run docker compose -f docker-compose.verapdf.yml up -d.';
  }
  return 'veraPDF verification is not enabled for this deployment. Set VERAPDF_SERVICE_URL in Vercel environment variables.';
}

function resolveInfoUrl(serviceUrl: string): string {
  const parsed = new URL(serviceUrl);
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');

  if (/\/api\/info$/i.test(normalizedPath)) return parsed.toString();
  if (/\/api\/validate(?:\/[^/]+)?$/i.test(normalizedPath)) {
    parsed.pathname = normalizedPath.replace(/\/validate(?:\/[^/]+)?$/i, '/info');
    return parsed.toString();
  }

  parsed.pathname = `${normalizedPath}/api/info`.replace(/\/{2,}/g, '/');
  return parsed.toString();
}

async function probeVerapdf(serviceUrl: string): Promise<boolean> {
  const infoUrl = resolveInfoUrl(serviceUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3_000);

  try {
    const response = await fetch(infoUrl, {
      method: 'GET',
      signal: controller.signal,
      cache: 'no-store'
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export async function GET() {
  const profile  = getConfiguredProfile();
  const resolved = resolveServiceUrl();
  const serviceUrl = resolved.url;

  if (!serviceUrl) {
    return NextResponse.json(
      {
        configured: false,
        reachable: false,
        source: resolved.source,
        profile,
        reason:
          process.env.NODE_ENV === 'development'
            ? 'Set VERAPDF_SERVICE_URL, or run local docker-compose in development.'
            : 'Set VERAPDF_SERVICE_URL in Vercel environment variables to enable verification.'
      },
      { status: 503 }
    );
  }

  let reachable = false;
  try {
    reachable = await probeVerapdf(serviceUrl);
  } catch {
    reachable = false;
  }

  return NextResponse.json(
    {
      configured: true,
      reachable,
      source: resolved.source,
      profile
    },
    { status: reachable ? 200 : 503 }
  );
}

export async function POST(request: NextRequest) {
  const traceId = newTraceId();
  const ip        = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  const referer   = request.headers.get('referer')    ?? '-';
  const userAgent = request.headers.get('user-agent') ?? '-';
  const path      = new URL(request.url).pathname;

  // Tracks the final status + byte count so the Combined Log entry is always written.
  let responseStatus = 500;
  let responseBytes  = 0;

  function respond(response: NextResponse | Response, bytes: number): Response {
    responseStatus = response.status;
    responseBytes  = bytes;
    return response;
  }

  logTrace(traceId, 'vera.request.received', { ip, path });

  try {
    const rl = rateLimit(ip, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
    if (!rl.allowed) {
      const body = { error: 'Too many requests. Please try again later.' };
      logTrace(traceId, 'vera.rate_limited', { ip });
      return respond(
        NextResponse.json(body, { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }),
        jsonByteLength(body)
      );
    }

    const resolved   = resolveServiceUrl();
    const serviceUrl = resolved.url;
    if (!serviceUrl) {
      const body = { attempted: false, reason: notConfiguredReason() };
      logTrace(traceId, 'vera.not_configured');
      return respond(NextResponse.json(body, { status: 503 }), jsonByteLength(body));
    }

    const formData = await request.formData().catch(() => null);
    const file     = formData?.get('file');

    if (!(file instanceof File)) {
      const body = { error: 'Expected multipart field "file".' };
      return respond(NextResponse.json(body, { status: 400 }), jsonByteLength(body));
    }

    const fileName = file.name?.trim() || 'document.pdf';
    if (!fileName.toLowerCase().endsWith('.pdf')) {
      const body = { error: 'Only PDF uploads are supported for veraPDF verification.' };
      return respond(NextResponse.json(body, { status: 400 }), jsonByteLength(body));
    }

    const profile = getConfiguredProfile();
    let upstreamUrl: string;
    try {
      upstreamUrl = resolveValidationUrl(serviceUrl, profile);
    } catch {
      const body = { error: 'Invalid VERAPDF_SERVICE_URL configuration.' };
      return respond(NextResponse.json(body, { status: 500 }), jsonByteLength(body));
    }

    logTrace(traceId, 'vera.upstream.request', {
      url:       upstreamUrl,
      profile,
      fileBytes: file.size,
      fileName
    });

    const upstreamForm = new FormData();
    upstreamForm.append('file', file, fileName);

    const headers = new Headers({ Accept: 'application/json' });
    if (process.env.VERAPDF_SERVICE_TOKEN) {
      headers.set('Authorization', `Bearer ${process.env.VERAPDF_SERVICE_TOKEN}`);
    }
    if (process.env.VERAPDF_SERVICE_API_KEY) {
      headers.set('x-api-key', process.env.VERAPDF_SERVICE_API_KEY);
    }

    const timeoutMs  = getConfiguredTimeoutMs();
    const controller = new AbortController();
    const timer      = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const upstream = await fetch(upstreamUrl, {
        method: 'POST',
        body:   upstreamForm,
        headers,
        signal: controller.signal,
        cache:  'no-store'
      });

      if (!upstream.ok) {
        const message = await upstream.text().catch(() => '');
        logTrace(traceId, 'vera.upstream.error', { status: upstream.status });
        const body = {
          error: `veraPDF backend failed with status ${upstream.status}.`,
          ...(process.env.NODE_ENV === 'development' ? { detail: message.slice(0, 500) } : {})
        };
        return respond(
          NextResponse.json(body, {
            status: upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502
          }),
          jsonByteLength(body)
        );
      }

      const contentType   = upstream.headers.get('content-type') ?? '';
      const reportPayload = await upstream.text();
      const normalized    = normalizeVerapdfPayload(reportPayload, contentType);

      const result: VerapdfResult = {
        attempted: true,
        ...normalized
      };

      if (result.compliant === undefined && !result.reason) {
        result.reason = 'veraPDF response did not include a compliance verdict.';
      }

      logTrace(traceId, 'vera.upstream.response', {
        status:        upstream.status,
        profile:       result.profile ?? profile,
        compliant:     result.compliant,
        passedRules:   result.summary?.passedRules,
        failedRules:   result.summary?.failedRules,
        passedChecks:  result.summary?.passedChecks,
        failedChecks:  result.summary?.failedChecks,
        responseBytes: Buffer.byteLength(reportPayload, 'utf8')
      });

      return respond(
        NextResponse.json(result, {
          status: 200,
          headers: { 'cache-control': 'no-store' }
        }),
        jsonByteLength(result)
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        const body = { attempted: true, reason: 'veraPDF request timed out.' };
        logTrace(traceId, 'vera.upstream.timeout', { timeoutMs });
        return respond(NextResponse.json(body, { status: 504 }), jsonByteLength(body));
      }
      const body = {
        attempted: true,
        reason:
          resolved.source === 'dev-default'
            ? 'Failed to contact local veraPDF backend at http://127.0.0.1:8081. Start it with docker compose -f docker-compose.verapdf.yml up -d.'
            : 'Failed to contact veraPDF backend.',
        ...(process.env.NODE_ENV === 'development'
          ? { detail: error instanceof Error ? error.message : 'Unknown error' }
          : {})
      };
      logTrace(traceId, 'vera.upstream.unreachable', {
        error: error instanceof Error ? error.message : 'unknown'
      });
      return respond(NextResponse.json(body, { status: 502 }), jsonByteLength(body));
    } finally {
      clearTimeout(timer);
    }
  } finally {
    logRequest({
      ip,
      method:        'POST',
      path,
      status:        responseStatus,
      responseBytes,
      referer,
      userAgent
    });
  }
}
