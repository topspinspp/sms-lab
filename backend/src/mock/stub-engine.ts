import type {
  MockGatewayConfig,
  ProtocolType,
  StubAccount,
  StubReportAction,
  StubRule,
  StubSubmitAction,
} from '@sms-lab/shared';

export interface StubAuthResult {
  ok: boolean;
  statusCode: number;
  reason?: string;
  secretUsed: string;
  matchedAccount?: StubAccount;
}

export interface StubDecision {
  submitAction: StubSubmitAction;
  submitErrorCode: number;
  submitDelayMs: number;
  reportAction: StubReportAction;
  reportStat: string;
  reportErrorCode: number;
  reportDelayMs: number;
  matchedRuleId?: string;
}

export function normalizeRemoteIp(ip?: string): string {
  if (!ip) return '';
  const trimmed = ip.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

/**
 * Guard against catastrophic backtracking (ReDoS) in user-supplied /regex/flags rules.
 * Rejects patterns > 200 chars, backreferences (\1..\9), and nested quantifiers.
 */
export function isSafeRegexPattern(rawPattern: string): boolean {
  const pattern = rawPattern.trim();
  if (!pattern.startsWith('/') || pattern.lastIndexOf('/') <= 0) return true;
  const match = pattern.match(/^\/(.+)\/([gimsuy]*)$/);
  if (!match) return false;
  const body = match[1];
  if (body.length > 200) return false;
  // Disallow backreferences (\1..\9)
  if (/\\[1-9]/.test(body)) return false;
  // Disallow nested quantifiers like (a+)+, (a*)*, (a+){2,}, (.+?)+
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{?]/.test(body)) return false;
  if (/\((?:[^()\\]|\\.)*\{[0-9]+,[0-9]*\}(?:[^()\\]|\\.)*\)[+*{?]/.test(body)) return false;
  try {
    new RegExp(body, match[2].replace(/[gy]/g, ''));
    return true;
  } catch {
    return false;
  }
}

function matchesScope(scope: string, instanceId: string, protocol: ProtocolType): boolean {
  return scope === '*' || scope === instanceId || scope === protocol;
}

function stripPhoneCountryPrefix(phone: string): string {
  const cleaned = phone.trim().replace(/^\+/, '');
  return cleaned.startsWith('86') && cleaned.length > 11 ? cleaned.slice(2) : cleaned;
}

interface CompiledMatcher {
  kind: 'exact' | 'prefix' | 'regex' | 'keyword';
  raw: string;
  stripped?: string;
  lower?: string;
  regex?: RegExp;
}

interface CompiledStubRule {
  rule: StubRule;
  scope: string;
  accountMatcher?: CompiledMatcher;
  phoneMatcher?: CompiledMatcher;
  contentMatcher?: CompiledMatcher;
  reportStat: string;
}

interface ScopedRuleIndex {
  rules: CompiledStubRule[];
  hasAnyRule: boolean;
  hasKeywordRule: boolean;
}

function computeDelay(
  baseMs: number,
  jitterMs = 0,
  slowRate = 0,
  slowDelayMs = 0
): number {
  let delay = Math.max(0, baseMs);
  if (jitterMs > 0) {
    delay += (Math.random() * 2 - 1) * jitterMs;
  }
  if (slowRate > 0 && slowDelayMs > 0 && Math.random() < slowRate) {
    delay += slowDelayMs;
  }
  return Math.max(0, Math.round(delay));
}

function authRejectedCode(protocol: ProtocolType, kind: 'bad_account' | 'bad_auth' | 'max_conn'): number {
  if (protocol === 'cmpp2' || protocol === 'cmpp3') {
    if (kind === 'bad_account') return 2;
    if (kind === 'bad_auth') return 3;
    return 5; // CMPP: exceed max connections (or reserved busy)
  }
  if (protocol === 'sgip12') {
    return kind === 'max_conn' ? 3 : 1;
  }
  // smgp3
  if (kind === 'max_conn') return 2;
  return 21;
}

export class StubEngine {
  private accounts: StubAccount[] = [];
  private rules: StubRule[] = [];
  private compiledRules: CompiledStubRule[] = [];
  private readonly scopeIndexCache = new Map<string, ScopedRuleIndex>();
  private readonly ruleHits = new Map<string, number>();
  private readonly externalRuleHits = new Map<string, Record<string, number>>();
  private readonly regexCache = new Map<string, RegExp | null>();

  setAccounts(accounts: StubAccount[]): void {
    this.accounts = accounts.map((a) => ({
      ...a,
      instanceId: (a.instanceId || '*').trim(),
      allowedIps: [...(a.allowedIps ?? [])],
    }));
  }

  getAccounts(): StubAccount[] {
    return this.accounts.map((a) => ({ ...a, allowedIps: [...a.allowedIps] }));
  }

  private compilePattern(rawPattern: string | undefined, mode: 'phone' | 'keyword' | 'account'): CompiledMatcher | undefined {
    const pattern = (rawPattern ?? '').trim();
    if (!pattern) return undefined;
    if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
      return {
        kind: 'regex',
        raw: pattern,
        regex: this.getCompiledRegex(pattern) ?? undefined,
      };
    }
    if (mode === 'keyword') {
      return {
        kind: 'keyword',
        raw: pattern,
        lower: pattern.toLowerCase(),
      };
    }
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      return {
        kind: 'prefix',
        raw: prefix,
        stripped: mode === 'phone' ? stripPhoneCountryPrefix(prefix) : undefined,
      };
    }
    return {
      kind: 'exact',
      raw: pattern,
      stripped: mode === 'phone' ? stripPhoneCountryPrefix(pattern) : undefined,
    };
  }

  private matchesCompiled(
    value: string,
    matcher: CompiledMatcher,
    mode: 'phone' | 'keyword' | 'account'
  ): boolean {
    switch (matcher.kind) {
      case 'regex':
        return matcher.regex ? matcher.regex.test(value) : false;
      case 'keyword':
        return value.toLowerCase().includes(matcher.lower!);
      case 'prefix':
        if (value.startsWith(matcher.raw)) return true;
        if (mode === 'phone' && matcher.stripped) {
          return stripPhoneCountryPrefix(value).startsWith(matcher.stripped);
        }
        return false;
      case 'exact':
        if (value === matcher.raw) return true;
        if (mode === 'phone' && matcher.stripped !== undefined) {
          return stripPhoneCountryPrefix(value) === matcher.stripped;
        }
        return false;
    }
  }

  setRules(rules: StubRule[]): void {
    this.rules = [...rules].sort((a, b) => a.priority - b.priority);
    this.regexCache.clear();
    this.compiledRules = [];
    for (const r of this.rules) {
      if (!r.enabled) continue;
      this.compiledRules.push({
        rule: r,
        scope: (r.instanceId || '*').trim(),
        accountMatcher: this.compilePattern(r.accountPattern, 'account'),
        phoneMatcher: this.compilePattern(r.phonePattern, 'phone'),
        contentMatcher: this.compilePattern(r.contentKeyword, 'keyword'),
        reportStat: (r.reportStat || '').slice(0, 7),
      });
    }
    this.scopeIndexCache.clear();
  }

  getRulesWithHits(): StubRule[] {
    return this.rules.map((r) => {
      let extHits = 0;
      for (const map of this.externalRuleHits.values()) {
        extHits += map[r.id] ?? 0;
      }
      return {
        ...r,
        hitCount: (this.ruleHits.get(r.id) ?? 0) + extHits,
      };
    });
  }

  getRuleHitsRecord(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of this.ruleHits) {
      out[k] = v;
    }
    return out;
  }

  setExternalRuleHits(sourceId: string, hits: Record<string, number>): void {
    this.externalRuleHits.set(sourceId, hits);
  }

  clearExternalRuleHits(sourceId: string): void {
    this.externalRuleHits.delete(sourceId);
  }

  resetHits(): void {
    this.ruleHits.clear();
    this.externalRuleHits.clear();
  }

  private getScopeIndex(instanceId: string, protocol: ProtocolType): ScopedRuleIndex {
    const key = `${instanceId}\0${protocol}`;
    let cached = this.scopeIndexCache.get(key);
    if (cached) return cached;

    const rules: CompiledStubRule[] = [];
    let hasKeywordRule = false;
    for (const cr of this.compiledRules) {
      if (matchesScope(cr.scope, instanceId, protocol)) {
        rules.push(cr);
        if (cr.contentMatcher) hasKeywordRule = true;
      }
    }
    cached = {
      rules,
      hasAnyRule: rules.length > 0,
      hasKeywordRule,
    };
    this.scopeIndexCache.set(key, cached);
    return cached;
  }

  hasContentKeywordRule(instanceId: string, protocol: ProtocolType): boolean {
    return this.getScopeIndex(instanceId, protocol).hasKeywordRule;
  }

  findAccount(
    instanceId: string,
    protocol: ProtocolType,
    accountName: string
  ): StubAccount | undefined {
    // Prefer exact instanceId match over protocol/wildcard match
    const candidates = this.accounts.filter(
      (a) => a.account === accountName && matchesScope(a.instanceId, instanceId, protocol)
    );
    if (candidates.length === 0) return undefined;
    return (
      candidates.find((a) => a.instanceId === instanceId) ??
      candidates.find((a) => a.instanceId === protocol) ??
      candidates[0]
    );
  }

  authenticate(params: {
    instanceId: string;
    protocol: ProtocolType;
    authMode: 'permissive' | 'strict';
    defaultSecret: string;
    account: string;
    remoteIp: string;
    activeAccountConnections: number;
    verifyCredentials: (secret: string) => boolean;
  }): StubAuthResult {
    const entry = this.findAccount(params.instanceId, params.protocol, params.account);
    const normIp = normalizeRemoteIp(params.remoteIp);

    if (params.authMode === 'permissive') {
      if (entry && !entry.enabled) {
        return {
          ok: false,
          statusCode: authRejectedCode(params.protocol, 'bad_account'),
          reason: `Account "${params.account}" is disabled`,
          secretUsed: entry.password,
        };
      }
      if (entry && entry.allowedIps.length > 0 && !entry.allowedIps.includes(normIp)) {
        return {
          ok: false,
          statusCode: authRejectedCode(params.protocol, 'bad_account'),
          reason: `IP ${normIp} is not in allowlist`,
          secretUsed: entry.password,
        };
      }
      if (entry && entry.maxConnections > 0 && params.activeAccountConnections >= entry.maxConnections) {
        return {
          ok: false,
          statusCode: authRejectedCode(params.protocol, 'max_conn'),
          reason: `Account "${params.account}" reached maxConnections (${entry.maxConnections})`,
          secretUsed: entry.password,
        };
      }
      return {
        ok: true,
        statusCode: 0,
        secretUsed: entry?.password ?? params.defaultSecret ?? 'mock-secret',
        matchedAccount: entry,
      };
    }

    // Strict auth mode
    if (!entry || !entry.enabled) {
      return {
        ok: false,
        statusCode: authRejectedCode(params.protocol, 'bad_account'),
        reason: `Unknown or disabled SP account "${params.account}"`,
        secretUsed: params.defaultSecret ?? 'mock-secret',
      };
    }
    if (entry.allowedIps.length > 0 && !entry.allowedIps.includes(normIp)) {
      return {
        ok: false,
        statusCode: authRejectedCode(params.protocol, 'bad_account'),
        reason: `Client IP ${normIp} denied by SP allowlist`,
        secretUsed: entry.password,
      };
    }
    if (!params.verifyCredentials(entry.password)) {
      return {
        ok: false,
        statusCode: authRejectedCode(params.protocol, 'bad_auth'),
        reason: `Invalid credentials for account "${params.account}"`,
        secretUsed: entry.password,
      };
    }
    if (entry.maxConnections > 0 && params.activeAccountConnections >= entry.maxConnections) {
      return {
        ok: false,
        statusCode: authRejectedCode(params.protocol, 'max_conn'),
        reason: `Account "${params.account}" exceeded maxConnections=${entry.maxConnections}`,
        secretUsed: entry.password,
      };
    }

    return {
      ok: true,
      statusCode: 0,
      secretUsed: entry.password,
      matchedAccount: entry,
    };
  }

  private getCompiledRegex(pattern: string): RegExp | null {
    if (this.regexCache.has(pattern)) {
      return this.regexCache.get(pattern) ?? null;
    }
    let compiled: RegExp | null = null;
    if (isSafeRegexPattern(pattern)) {
      const match = pattern.match(/^\/(.+)\/([gimsuy]*)$/);
      if (match) {
        try {
          compiled = new RegExp(match[1], match[2].replace(/[gy]/g, ''));
        } catch {
          compiled = null;
        }
      }
    }
    this.regexCache.set(pattern, compiled);
    return compiled;
  }

  private matchPattern(
    value: string,
    rawPattern: string,
    mode: 'phone' | 'keyword' | 'account'
  ): boolean {
    const pattern = rawPattern.trim();
    if (!pattern) return true;

    if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
      const re = this.getCompiledRegex(pattern);
      return re ? re.test(value) : false;
    }

    if (mode === 'keyword') {
      return value.toLowerCase().includes(pattern.toLowerCase());
    }

    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (value.startsWith(prefix)) return true;
      if (mode === 'phone') {
        const strippedVal = stripPhoneCountryPrefix(value);
        const strippedPrefix = stripPhoneCountryPrefix(prefix);
        return strippedVal.startsWith(strippedPrefix);
      }
      return false;
    }

    if (value === pattern) return true;
    if (mode === 'phone') {
      return stripPhoneCountryPrefix(value) === stripPhoneCountryPrefix(pattern);
    }
    return false;
  }

  private findMatchingCompiledRule(
    idx: ScopedRuleIndex,
    phone: string,
    account: string,
    getContent?: () => string
  ): CompiledStubRule | undefined {
    let cachedContent: string | undefined;
    for (const cr of idx.rules) {
      if (cr.accountMatcher && !this.matchesCompiled(account, cr.accountMatcher, 'account')) {
        continue;
      }
      if (cr.phoneMatcher && !this.matchesCompiled(phone, cr.phoneMatcher, 'phone')) {
        continue;
      }
      if (cr.contentMatcher) {
        if (cachedContent === undefined) {
          cachedContent = getContent ? getContent() : '';
        }
        if (!this.matchesCompiled(cachedContent, cr.contentMatcher, 'keyword')) {
          continue;
        }
      }
      return cr;
    }
    return undefined;
  }

  evaluateSubmit(params: {
    instanceId: string;
    protocol: ProtocolType;
    config: MockGatewayConfig;
    phones: string[];
    account: string;
    throttled: boolean;
    defaultThrottleCode: number;
    defaultReportErrorCode: number;
    getContent?: () => string;
  }): StubDecision {
    // Enforce instance maxTps throttling before evaluating custom rules so rate limits cannot be bypassed
    if (params.throttled) {
      return {
        submitAction: 'reject',
        submitErrorCode: params.defaultThrottleCode,
        submitDelayMs: computeDelay(
          params.config.submitDelayMs,
          params.config.submitDelayJitterMs ?? 0,
          params.config.slowResponseRate ?? 0,
          params.config.slowResponseDelayMs ?? 0
        ),
        reportAction: 'drop',
        reportStat: 'DELIVRD',
        reportErrorCode: 0,
        reportDelayMs: 0,
      };
    }

    const idx = this.getScopeIndex(params.instanceId, params.protocol);
    let matched: CompiledStubRule | undefined;

    if (idx.hasAnyRule) {
      const phones = params.phones;
      if (phones.length <= 1) {
        matched = this.findMatchingCompiledRule(
          idx,
          phones[0] ?? '',
          params.account,
          idx.hasKeywordRule ? params.getContent : undefined
        );
      } else {
        for (let i = 0; i < phones.length; i++) {
          matched = this.findMatchingCompiledRule(
            idx,
            phones[i],
            params.account,
            idx.hasKeywordRule ? params.getContent : undefined
          );
          if (matched) break;
        }
      }
    }

    if (matched) {
      const r = matched.rule;
      this.ruleHits.set(r.id, (this.ruleHits.get(r.id) ?? 0) + 1);
      return {
        submitAction: r.submitAction,
        submitErrorCode:
          r.submitAction === 'reject'
            ? (r.submitErrorCode ?? params.config.submitErrorCode ?? 8)
            : 0,
        submitDelayMs: computeDelay(
          r.submitDelayMs ?? params.config.submitDelayMs,
          r.submitDelayJitterMs ?? params.config.submitDelayJitterMs ?? 0,
          0,
          0
        ),
        reportAction: r.reportAction,
        reportStat:
          matched.reportStat || (params.config.reportErrorStat || 'UNDELIV').slice(0, 7),
        reportErrorCode: r.reportErrorCode ?? params.defaultReportErrorCode,
        reportDelayMs: computeDelay(
          r.reportDelayMs ?? params.config.reportDelayMs,
          r.reportDelayJitterMs ?? 0,
          0,
          0
        ),
        matchedRuleId: r.id,
      };
    }

    const submitDelayMs = computeDelay(
      params.config.submitDelayMs,
      params.config.submitDelayJitterMs ?? 0,
      params.config.slowResponseRate ?? 0,
      params.config.slowResponseDelayMs ?? 0
    );

    if (params.throttled) {
      return {
        submitAction: 'reject',
        submitErrorCode: params.defaultThrottleCode,
        submitDelayMs,
        reportAction: 'drop',
        reportStat: 'DELIVRD',
        reportErrorCode: 0,
        reportDelayMs: 0,
      };
    }

    if (params.config.submitFailRate > 0 && Math.random() < params.config.submitFailRate) {
      return {
        submitAction: 'reject',
        submitErrorCode: params.config.submitErrorCode || params.defaultThrottleCode,
        submitDelayMs,
        reportAction: 'drop',
        reportStat: 'DELIVRD',
        reportErrorCode: 0,
        reportDelayMs: 0,
      };
    }

    const failReport =
      params.config.reportFailRate > 0 && Math.random() < params.config.reportFailRate;

    return {
      submitAction: 'accept',
      submitErrorCode: 0,
      submitDelayMs,
      reportAction: failReport ? 'fail' : 'deliver',
      reportStat: failReport
        ? (params.config.reportErrorStat || 'UNDELIV').slice(0, 7)
        : 'DELIVRD',
      reportErrorCode: failReport ? params.defaultReportErrorCode : 0,
      reportDelayMs: Math.max(0, params.config.reportDelayMs),
    };
  }

  evaluateReportForPhone(params: {
    instanceId: string;
    protocol: ProtocolType;
    config: MockGatewayConfig;
    phone: string;
    account: string;
    defaultReportErrorCode: number;
    getContent?: () => string;
  }): {
    reportAction: StubReportAction;
    reportStat: string;
    reportErrorCode: number;
    reportDelayMs: number;
  } {
    const idx = this.getScopeIndex(params.instanceId, params.protocol);
    const matched = idx.hasAnyRule
      ? this.findMatchingCompiledRule(
          idx,
          params.phone,
          params.account,
          idx.hasKeywordRule ? params.getContent : undefined
        )
      : undefined;
    if (matched) {
      const r = matched.rule;
      return {
        reportAction: r.reportAction,
        reportStat:
          matched.reportStat || (params.config.reportErrorStat || 'UNDELIV').slice(0, 7),
        reportErrorCode: r.reportErrorCode ?? params.defaultReportErrorCode,
        reportDelayMs: computeDelay(
          r.reportDelayMs ?? params.config.reportDelayMs,
          r.reportDelayJitterMs ?? 0,
          0,
          0
        ),
      };
    }

    const failReport =
      params.config.reportFailRate > 0 && Math.random() < params.config.reportFailRate;
    return {
      reportAction: failReport ? 'fail' : 'deliver',
      reportStat: failReport
        ? (params.config.reportErrorStat || 'UNDELIV').slice(0, 7)
        : 'DELIVRD',
      reportErrorCode: failReport ? params.defaultReportErrorCode : 0,
      reportDelayMs: Math.max(0, params.config.reportDelayMs),
    };
  }
}
