export function inRange(value: number, min: number, max: number): boolean {
  return Number.isFinite(value) && value >= min && value <= max;
}

export function integerInRange(value: number, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && inRange(value, min, max);
}

export function isPhoneNumber(value: string): boolean {
  return /^\+?\d{3,20}$/.test(value) && value.length <= 20;
}

export function isHttpUrl(value: string, maxLength = 1000): boolean {
  if (value.length > maxLength || !/^https?:\/\/[^\s/\\?#]/i.test(value) || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

// Wildcard addresses are valid for bind(), but never identify a callback recipient.
export function isHttpPushUrl(value: string, maxLength = 500): boolean {
  if (!isHttpUrl(value, maxLength)) return false;
  return !['0.0.0.0', '[::]', '[::ffff:0:0]'].includes(new URL(value).hostname);
}

export function isHost(value: string): boolean {
  if (!value || /[\s/\\?#@]/.test(value)) return false;
  if (value.includes(':')) {
    try {
      return new URL('http://[' + value + ']').hostname.length > 0;
    } catch {
      return false;
    }
  }
  if (/^[\d.]+$/.test(value)) {
    const parts = value.split('.');
    return parts.length === 4 && parts.every((s) => /^(0|[1-9]\d{0,2})$/.test(s) && Number(s) <= 255);
  }
  return value.length <= 253 && value.replace(/\.$/, '').split('.').every((label) =>
    /^[\p{L}\p{N}_-]{1,63}$/u.test(label) && !label.startsWith('-') && !label.endsWith('-')
  );
}
