const CREDENTIAL_KEY = [
  'api[_ -]?key',
  'access[_ -]?token',
  'refresh[_ -]?token',
  'auth(?:orization)?[_ -]?code',
  'client[_ -]?secret',
  'secret',
  'password',
  'token',
  'credential',
  '授权码',
  '访问令牌',
  '令牌',
  '密码',
].join('|');

const CREDENTIAL_LIKE_REASON = new RegExp(
  `(?:${CREDENTIAL_KEY})\\s*(?:=|＝|:|：)|\\bauthorization\\s*(?:=|＝|:|：)|\\bbearer\\s+\\S{8,}`,
  'i',
);

export function containsCredentialLikeReason(value: string): boolean {
  return CREDENTIAL_LIKE_REASON.test(value);
}
