import { NextRequest, NextResponse } from 'next/server';
import { rateLimit } from '@/lib/rate-limit';
import { logRequest, logTrace, newTraceId, jsonByteLength } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const DEFAULT_OCR_TIMEOUT_MS = 240_000;
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;

function getConfiguredTimeoutMs(): number {
  const raw = Number(process.env.OCR_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_OCR_TIMEOUT_MS;
  return Math.min(raw, 600_000);
}

export async function POST(request: NextRequest) {
  const traceId = newTraceId();
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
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

  logTrace(traceId, 'ocr.request.received', { ip, path });

  try {
    const rl = rateLimit(ip, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS);
    if (!rl.allowed) {
      const body = { error: 'Too many requests. Please try again later.' };
      logTrace(traceId, 'ocr.rate_limited', { ip });
      return respond(
        NextResponse.json(body, { status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }),
        jsonByteLength(body)
      );
    }

    const serviceUrl = process.env.OCR_SERVICE_URL;
    if (!serviceUrl) {
      const body = { error: 'OCR service is not configured (set OCR_SERVICE_URL).' };
      logTrace(traceId, 'ocr.not_configured');
      return respond(NextResponse.json(body, { status: 503 }), jsonByteLength(body));
    }

    const formData = await request.formData().catch(() => null);
    const file     = formData?.get('file');
    const language = formData?.get('language');

    if (!(file instanceof File)) {
      const body = { error: 'Expected multipart field "file".' };
      return respond(NextResponse.json(body, { status: 400 }), jsonByteLength(body));
    }

    const fileName = file.name?.trim() || 'document.pdf';
    if (!fileName.toLowerCase().endsWith('.pdf')) {
      const body = { error: 'Only PDF uploads are supported for OCR.' };
      return respond(NextResponse.json(body, { status: 400 }), jsonByteLength(body));
    }

    const fileSizeBytes = file.size;
    const langValue     = typeof language === 'string' && language.trim() ? language.trim() : undefined;

    logTrace(traceId, 'ocr.upstream.request', {
      url:        serviceUrl,
      fileBytes:  fileSizeBytes,
      fileName,
      ...(langValue ? { language: langValue } : {})
    });

    const upstreamForm = new FormData();
    upstreamForm.append('file', file, fileName);
    if (langValue) {
      upstreamForm.append('language', langValue);
    }

    const headers = new Headers();
    if (process.env.OCR_SERVICE_TOKEN) {
      headers.set('Authorization', `Bearer ${process.env.OCR_SERVICE_TOKEN}`);
    }
    if (process.env.OCR_SERVICE_API_KEY) {
      headers.set('x-api-key', process.env.OCR_SERVICE_API_KEY);
    }

    const timeoutMs   = getConfiguredTimeoutMs();
    const controller  = new AbortController();
    const timer       = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const upstream = await fetch(serviceUrl, {
        method: 'POST',
        body:   upstreamForm,
        headers,
        signal: controller.signal,
        cache:  'no-store'
      });

      if (!upstream.ok) {
        const message = await upstream.text().catch(() => '');
        logTrace(traceId, 'ocr.upstream.error', { status: upstream.status });
        const body = {
          error: `OCR backend failed with status ${upstream.status}.`,
          ...(process.env.NODE_ENV === 'development' ? { detail: message.slice(0, 500) } : {})
        };
        return respond(
          NextResponse.json(body, {
            status: upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502
          }),
          jsonByteLength(body)
        );
      }

      const outputBytes = await upstream.arrayBuffer();
      if (!outputBytes.byteLength) {
        const body = { error: 'OCR backend returned an empty response.' };
        logTrace(traceId, 'ocr.upstream.empty_response');
        return respond(NextResponse.json(body, { status: 502 }), jsonByteLength(body));
      }

      logTrace(traceId, 'ocr.upstream.response', {
        status:        upstream.status,
        outputBytes:   outputBytes.byteLength,
        outputKB:      Math.round(outputBytes.byteLength / 1024)
      });

      return respond(
        new Response(outputBytes, {
          status: 200,
          headers: {
            'content-type':  'application/pdf',
            'cache-control': 'no-store'
          }
        }),
        outputBytes.byteLength
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        const body = { error: 'OCR request timed out.' };
        logTrace(traceId, 'ocr.upstream.timeout', { timeoutMs });
        return respond(NextResponse.json(body, { status: 504 }), jsonByteLength(body));
      }
      const body = {
        error: 'Failed to contact OCR backend.',
        ...(process.env.NODE_ENV === 'development'
          ? { detail: error instanceof Error ? error.message : 'Unknown error' }
          : {})
      };
      logTrace(traceId, 'ocr.upstream.unreachable', {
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
