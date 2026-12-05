import { createHash, createHmac } from 'node:crypto';

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service?: string;
}

export interface SigV4SignInput {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  credentials: SigV4Credentials;
  now?: Date;
}

export interface SignedRequestHeaders {
  headers: Record<string, string>;
  amzDate: string;
  canonicalRequest: string;
  stringToSign: string;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/**
 * RFC 3986 URI encoding required by AWS SigV4.
 */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeCanonicalPath(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  return pathname
    .split('/')
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join('/');
}

function buildCanonicalQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  searchParams.forEach((value, key) => {
    pairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  pairs.sort((a, b) => {
    if (a[0] === b[0]) return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    return a[0] < b[0] ? -1 : 1;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

/**
 * Signs an HTTP request using AWS Signature Version 4 (for Cloudflare R2 & S3-compatible stores).
 */
export function signAwsV4(input: SigV4SignInput): SignedRequestHeaders {
  const parsedUrl = new URL(input.url);
  const method = input.method.toUpperCase();
  const service = input.credentials.service ?? 's3';
  const region = input.credentials.region || 'auto';
  const payload = input.body ?? '';
  const payloadHash = sha256Hex(payload);
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());

  const lowerHeaders = new Map<string, string>();
  if (input.headers) {
    for (const [key, value] of Object.entries(input.headers)) {
      lowerHeaders.set(key.toLowerCase().trim(), value.trim().replace(/\s+/g, ' '));
    }
  }
  lowerHeaders.set('host', parsedUrl.host);
  lowerHeaders.set('x-amz-content-sha256', payloadHash);
  lowerHeaders.set('x-amz-date', amzDate);

  const sortedHeaderKeys = Array.from(lowerHeaders.keys()).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((key) => `${key}:${lowerHeaders.get(key)}\n`)
    .join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalUri = encodeCanonicalPath(parsedUrl.pathname);
  const canonicalQueryString = buildCanonicalQueryString(parsedUrl.searchParams);

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${input.credentials.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outputHeaders: Record<string, string> = {};
  for (const [key, value] of lowerHeaders.entries()) {
    if (key !== 'host') {
      outputHeaders[key] = value;
    }
  }
  outputHeaders.authorization = authorization;

  return {
    headers: outputHeaders,
    amzDate,
    canonicalRequest,
    stringToSign,
  };
}
