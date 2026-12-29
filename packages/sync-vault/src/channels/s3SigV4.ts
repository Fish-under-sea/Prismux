import { awsUriEncode, decodeSafe, hmacSha256, sha256Hex } from "./channelShared.js";

export interface S3SignedHeadersResult {
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
}

/**
 * 零外部依赖的 AWS Signature Version 4 纯函数签名器，兼容 S3 / R2 (`region: "auto"`) / B2 / MinIO。
 */
export function signS3Request(params: {
  method: string;
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadHashHex: string;
  extraHeaders?: Record<string, string>;
  date?: Date;
}): S3SignedHeadersResult {
  const now = params.date ?? new Date();
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const amzDate = iso;
  const dateStamp = iso.slice(0, 8);

  const canonicalHeadersMap = new Map<string, string>();
  canonicalHeadersMap.set("host", params.url.host);
  canonicalHeadersMap.set("x-amz-content-sha256", params.payloadHashHex);
  canonicalHeadersMap.set("x-amz-date", amzDate);

  if (params.extraHeaders) {
    for (const [key, val] of Object.entries(params.extraHeaders)) {
      canonicalHeadersMap.set(key.toLowerCase(), val.trim().replace(/\s+/g, " "));
    }
  }

  const sortedHeaderKeys = Array.from(canonicalHeadersMap.keys()).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((k) => `${k}:${canonicalHeadersMap.get(k) ?? ""}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const encodedPathSegments = params.url.pathname
    .split("/")
    .map((seg) => awsUriEncode(decodeSafe(seg), true));
  const canonicalUri = encodedPathSegments.join("/") || "/";

  const queryPairs: Array<[string, string]> = [];
  params.url.searchParams.forEach((value, key) => {
    queryPairs.push([awsUriEncode(key, true), awsUriEncode(value, true)]);
  });
  queryPairs.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
  );
  const canonicalQueryString = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");

  const canonicalRequest = [
    params.method.toUpperCase(),
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    params.payloadHashHex,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {};
  for (const key of sortedHeaderKeys) {
    outHeaders[key] = canonicalHeadersMap.get(key) ?? "";
  }
  outHeaders["Authorization"] = authorization;

  return {
    headers: outHeaders,
    canonicalRequest,
    stringToSign,
    signature,
  };
}
